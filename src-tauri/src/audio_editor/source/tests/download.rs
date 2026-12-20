use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use super::temp_root;
use crate::audio_editor::source::{
    download_chunk, SourceCache, SourceMeta, DEFAULT_SOURCE_DISK_BUDGET_BYTES, MIN_CHUNK_SIZE,
};

#[tokio::test]
async fn download_chunk_validates_206_and_resumes_and_retries() {
    use std::sync::atomic::AtomicUsize;
    let root = temp_root("dl");
    let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
    let port = server.server_addr().to_ip().unwrap().port();
    let base_url = format!("http://127.0.0.1:{port}");
    let payload: Vec<u8> = (0..(12 * 1024 * 1024u32))
        .map(|i| (i % 251) as u8)
        .collect();
    // chunk size clamped to min 4MB -> 3 chunks
    let candidate_size = MIN_CHUNK_SIZE;
    let meta = SourceMeta {
        file_id: "id_abc".into(),
        name: "audio.wav".into(),
        size_bytes: payload.len() as u64,
        md5: String::new(),
    };
    let body_clone = payload.clone();
    let hits = Arc::new(AtomicUsize::new(0));
    let hits_srv = hits.clone();
    let server_thread = std::thread::spawn(move || {
        for _ in 0..8 {
            let Ok(Some(req)) = server.recv_timeout(Duration::from_secs(5)) else {
                break;
            };
            let n = hits_srv.fetch_add(1, Ordering::Relaxed);
            if n == 0 {
                let resp = tiny_http::Response::from_string("slow down").with_status_code(429);
                let _ = req.respond(resp);
                continue;
            }
            let range = req
                .headers()
                .iter()
                .find(|h| h.field.as_str().as_str().eq_ignore_ascii_case("range"))
                .map(|h| h.value.as_str().to_string())
                .unwrap_or_default();
            let rest = range.trim_start_matches("bytes=");
            let (s, e) = rest.split_once('-').unwrap();
            let start: usize = s.parse().unwrap();
            let end: usize = e.parse().unwrap();
            let slice = body_clone[start..=end].to_vec();
            let len = slice.len();
            let resp = tiny_http::Response::from_data(slice)
                .with_status_code(206)
                .with_header(
                    tiny_http::Header::from_bytes(
                        &b"Content-Range"[..],
                        format!("bytes {start}-{end}/{}", body_clone.len()).as_bytes(),
                    )
                    .unwrap(),
                );
            let _ = len;
            let _ = req.respond(resp);
        }
    });
    let registry = Mutex::new(HashMap::new());
    let cache = SourceCache::new(root.clone(), DEFAULT_SOURCE_DISK_BUDGET_BYTES);
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();
    let res = download_chunk(
        &registry,
        &meta,
        &cache,
        candidate_size,
        0,
        "tok",
        &base_url,
        &client,
    )
    .await
    .unwrap();
    assert_eq!(res.chunk_index, 0);
    assert_eq!(res.done_chunks, vec![0]);
    assert!(!res.complete);
    // Second call is served from the bitmap without a new HTTP request.
    let before = hits.load(Ordering::Relaxed);
    let res2 = download_chunk(
        &registry,
        &meta,
        &cache,
        candidate_size,
        0,
        "tok",
        &base_url,
        &client,
    )
    .await
    .unwrap();
    assert_eq!(hits.load(Ordering::Relaxed), before);
    assert_eq!(res2.done_chunks, vec![0]);
    let rec = {
        let map = registry.lock().unwrap();
        let slot = map.get(&meta.file_id).unwrap().clone();
        let guard = slot.lock().unwrap();
        guard.clone()
    };
    let mut file = File::open(&rec.path).unwrap();
    let mut written = vec![0u8; candidate_size as usize];
    file.seek(SeekFrom::Start(0)).unwrap();
    file.read_exact(&mut written).unwrap();
    assert_eq!(written, payload[..candidate_size as usize]);
    server_thread.join().unwrap();
    let _ = fs::remove_dir_all(&root);
}

#[tokio::test]
async fn download_rejects_mismatched_content_range_without_writing() {
    let root = temp_root("badrange");
    let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
    let port = server.server_addr().to_ip().unwrap().port();
    let meta = SourceMeta {
        file_id: "id_bad".into(),
        name: "a.wav".into(),
        size_bytes: 100,
        md5: String::new(),
    };
    let t = std::thread::spawn(move || {
        if let Ok(Some(req)) = server.recv_timeout(Duration::from_secs(5)) {
            let resp = tiny_http::Response::from_data(vec![0u8; 100])
                .with_status_code(206)
                .with_header(
                    tiny_http::Header::from_bytes(&b"Content-Range"[..], b"bytes 10-109/110")
                        .unwrap(),
                );
            let _ = req.respond(resp);
        }
    });
    let registry = Mutex::new(HashMap::new());
    let cache = SourceCache::new(root.clone(), DEFAULT_SOURCE_DISK_BUDGET_BYTES);
    let client = reqwest::Client::new();
    let err = download_chunk(
        &registry,
        &meta,
        &cache,
        MIN_CHUNK_SIZE,
        0,
        "tok",
        &format!("http://127.0.0.1:{port}"),
        &client,
    )
    .await
    .unwrap_err();
    assert_eq!(err.code, "bad_content_range");
    t.join().unwrap();
    let _ = fs::remove_dir_all(&root);
}

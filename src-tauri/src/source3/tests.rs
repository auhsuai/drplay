//! Offline tests for Video source 3 metadata (plus `#[ignore]` live smoke).
//!
//! Fixtures under `tests/fixtures/` are deterministic snapshots of the
//! Worker-M detail/movies/search shapes and Upstream-KK search shape. Raw
//! fixture URLs/slugs live only here and in the registry, never in DTOs.

use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;
use std::time::Instant;

use super::client::{
    HttpRequest, HttpResponse, RetryPolicy, Source3Transport, TransportError, TransportErrorKind,
};
use super::cover::{
    cache_cover_in, read_cover_from_root, sniff_image_kind, CoverFetchResponse, CoverFetcher,
    ImageKind, MAX_COVER_BYTES,
};
use super::error::ErrorCode;
use super::resolve;

const TARGET_DETAIL: &str = include_str!("tests/fixtures/worker_detail_target.json");
const VM_DETAIL: &str = include_str!("tests/fixtures/worker_detail_vm_show.json");
const NC_ONLY_DETAIL: &str = include_str!("tests/fixtures/worker_detail_nc_only.json");
const MISMATCH_DETAIL: &str = include_str!("tests/fixtures/worker_detail_mismatch.json");
const KK_SEARCH: &str = include_str!("tests/fixtures/kk_search.json");
const KK_SEARCH_EMPTY: &str = include_str!("tests/fixtures/kk_search_empty.json");
const WORKER_SEARCH: &str = include_str!("tests/fixtures/worker_search.json");
const WORKER_MOVIES: &str = include_str!("tests/fixtures/worker_movies.json");

// ---------------------------------------------------------------------------
// Mock transport
// ---------------------------------------------------------------------------

struct MockTransport {
    calls: Mutex<Vec<HttpRequest>>,
    handler: Box<dyn Fn(&HttpRequest) -> Option<HttpResponse> + Send + Sync>,
}

impl MockTransport {
    fn new(handler: impl Fn(&HttpRequest) -> Option<HttpResponse> + Send + Sync + 'static) -> Self {
        Self {
            calls: Mutex::new(Vec::new()),
            handler: Box::new(handler),
        }
    }

    fn calls(&self) -> Vec<HttpRequest> {
        self.calls.lock().unwrap().clone()
    }
}

impl Source3Transport for MockTransport {
    fn send(
        &self,
        req: HttpRequest,
    ) -> Pin<Box<dyn Future<Output = Result<HttpResponse, TransportError>> + Send + '_>> {
        self.calls.lock().unwrap().push(req.clone());
        let reply = (self.handler)(&req);
        Box::pin(async move {
            reply.ok_or_else(|| TransportError::new(TransportErrorKind::Other, "no mock route"))
        })
    }
}

fn resp(status: u16, body: &str) -> HttpResponse {
    HttpResponse {
        status,
        body: body.as_bytes().to_vec(),
        headers: vec![("content-type".to_string(), "application/json".to_string())],
        final_url: None,
    }
}

fn path_of(req: &HttpRequest) -> String {
    url::Url::parse(&req.url)
        .map(|u| u.path().to_string())
        .unwrap_or_default()
}

fn assert_no_origin_header(requests: &[HttpRequest]) {
    for req in requests {
        assert!(
            !req.headers
                .iter()
                .any(|(name, _)| name.eq_ignore_ascii_case("origin")),
            "source3 request must not send Origin"
        );
    }
}

fn assert_clean_dto(json: &str) {
    assert!(
        !json.to_ascii_lowercase().contains("http://"),
        "raw http leaked: {json}"
    );
    assert!(
        !json.to_ascii_lowercase().contains("https://"),
        "raw https leaked: {json}"
    );
    assert!(!json.contains("raw.invalid"), "raw host leaked: {json}");
    assert!(
        !json.contains("bay-vien-ngoc-rong-z-kai"),
        "raw slug leaked: {json}"
    );
    assert!(!json.contains("tap-11"), "raw episode slug leaked: {json}");
    assert!(!json.contains("link_m3u8"), "raw field leaked: {json}");
    assert!(!json.contains("link_embed"), "raw field leaked: {json}");
}

fn target_detail_transport() -> MockTransport {
    MockTransport::new(|req| {
        let path = path_of(req);
        if path.ends_with("/movie-detail/bay-vien-ngoc-rong-z-kai") {
            Some(resp(200, TARGET_DETAIL))
        } else {
            None
        }
    })
}

// ---------------------------------------------------------------------------
// Detail / DTO
// ---------------------------------------------------------------------------

#[tokio::test]
async fn target_detail_filters_nc_and_keeps_two_kk_groups() {
    let transport = target_detail_transport();
    let detail = resolve::fetch_show_with(
        &transport,
        "bay-vien-ngoc-rong-z-kai",
        RetryPolicy::NO_DELAY,
    )
    .await
    .expect("target detail");

    assert_eq!(detail.servers.len(), 2, "only KK groups must survive");
    assert_eq!(detail.servers[0].key, "kk:vietsub");
    assert_eq!(detail.servers[0].label, "KK - Vietsub (167 tập)");
    assert_eq!(detail.servers[0].episode_count, 167);
    assert_eq!(detail.servers[1].key, "kk:long-tieng");
    assert_eq!(detail.servers[1].label, "KK - Lồng Tiếng (98 tập)");
    assert_eq!(detail.servers[1].episode_count, 98);
    assert!(detail.servers.iter().all(|g| g.kind == "hls"));
    assert_eq!(detail.episodes.len(), 167);

    let ep11 = detail
        .episodes
        .iter()
        .find(|g| g.key == "11")
        .expect("episode 11 group");
    assert_eq!(ep11.label, "Tập 11");
    assert_eq!(ep11.choices.len(), 2);
    assert!(ep11.choices.iter().all(|c| c.source_kind == "kk"));
    assert_eq!(ep11.choices[0].raw_episode_slug, "tap-11");
    assert!(ep11.choices.iter().all(|c| c
        .m3u8_url
        .as_deref()
        .is_some_and(|u| u.starts_with("https://"))));

    let view = super::convert_detail(&detail);
    assert!(view.id.starts_with("vs3_"));
    assert_eq!(view.servers.len(), 2);
    assert_eq!(view.episodes.len(), 167);
    let view_ep11 = view
        .episodes
        .iter()
        .find(|g| g.key == "11")
        .expect("view episode 11");
    assert_eq!(view_ep11.label, "Tập 11");
    assert_eq!(view_ep11.choices.len(), 2);
    assert!(view_ep11.choices.iter().all(|c| c.playable));
    assert_eq!(view_ep11.choices[0].server_label, "KK - Vietsub");
    assert_eq!(view_ep11.choices[1].server_label, "KK - Lồng Tiếng");
    assert!(view
        .episodes
        .iter()
        .all(|g| g.choices.iter().all(|c| c.id.starts_with("ve3_"))));

    assert_no_origin_header(&transport.calls());
    let json = serde_json::to_string(&view).unwrap();
    assert_clean_dto(&json);
}

#[tokio::test]
async fn dragon_ball_episode_11_choices_have_distinct_canonical_ids() {
    let transport = target_detail_transport();
    let detail = resolve::fetch_show_with(
        &transport,
        "bay-vien-ngoc-rong-z-kai",
        RetryPolicy::NO_DELAY,
    )
    .await
    .expect("target detail");
    let view = super::convert_detail(&detail);
    let ep11 = view.episodes.iter().find(|g| g.key == "11").unwrap();
    let ids: Vec<&str> = ep11.choices.iter().map(|c| c.id.as_str()).collect();
    assert_eq!(ids.len(), 2);
    assert_ne!(
        ids[0], ids[1],
        "episode IDs must differ across server groups"
    );
    let canonical = |id: &str| {
        id.strip_prefix("ve3_").is_some_and(|rest| {
            rest.len() == 24 && rest.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
        })
    };
    assert!(ids.iter().all(|id| canonical(id)), "ids={ids:?}");

    // Deterministic: converting the same fixture again yields the same IDs.
    let view2 = super::convert_detail(&detail);
    let ep11_2 = view2.episodes.iter().find(|g| g.key == "11").unwrap();
    let ids2: Vec<&str> = ep11_2.choices.iter().map(|c| c.id.as_str()).collect();
    assert_eq!(ids, ids2);
}

#[tokio::test]
async fn vm_detail_normalizes_crlf_group_and_hides_other_sources() {
    let transport = MockTransport::new(|req| {
        let path = path_of(req);
        if path.ends_with("/movie-detail/vm-show") {
            Some(resp(200, VM_DETAIL))
        } else {
            None
        }
    });
    let detail = resolve::fetch_show_with(&transport, "vm-show", RetryPolicy::NO_DELAY)
        .await
        .expect("vm detail");

    assert_eq!(detail.servers.len(), 2, "KK and VM only; NC/OF hidden");
    let vm = detail
        .servers
        .iter()
        .find(|g| g.kind == "wrapped_hls")
        .expect("VM group");
    assert_eq!(vm.key, "vm:vietsub-1");
    assert_eq!(vm.label, "VM - Vietsub #1 (3 tập)");
    assert_eq!(vm.episode_count, 3);
    assert!(detail.servers.iter().all(|g| g.key != "vm:vietsub\r\n#1"));
    assert!(detail.servers.iter().all(|g| !g.key.starts_with("nc:")));
    assert!(detail.servers.iter().all(|g| !g.key.starts_with("of:")));

    let ep1 = detail.episodes.iter().find(|g| g.key == "1").expect("ep 1");
    assert_eq!(ep1.label, "Tập 01", "KK label preferred when both exist");
    assert_eq!(ep1.choices.len(), 2);
    let vm_choice = ep1
        .choices
        .iter()
        .find(|c| c.source_kind == "vm")
        .expect("vm choice");
    assert_eq!(vm_choice.server_label, "VM - Vietsub #1");
    assert_eq!(vm_choice.kind, "wrapped_hls");
    assert!(vm_choice
        .embed_url
        .as_deref()
        .is_some_and(|u| u.starts_with("https://")));
    assert!(vm_choice
        .subtitle_url
        .as_deref()
        .is_some_and(|u| u.starts_with("https://")));

    let view = super::convert_detail(&detail);
    assert_eq!(view.servers.len(), 2);
    let vm_view = view
        .servers
        .iter()
        .find(|s| s.key == "vm:vietsub-1")
        .expect("vm view group");
    assert_eq!(vm_view.label, "VM - Vietsub #1 (3 tập)");
    let vm_ep = view
        .episodes
        .iter()
        .find(|g| g.key == "1")
        .unwrap()
        .choices
        .iter()
        .find(|c| c.kind == "wrapped_hls")
        .expect("vm view choice");
    assert!(vm_ep.id.starts_with("ve3_"));
    assert_eq!(vm_ep.server_label, "VM - Vietsub #1");
    assert!(vm_ep.playable);

    let json = serde_json::to_string(&view).unwrap();
    assert_clean_dto(&json);
    assert!(!json.contains("vm-embed"), "raw embed leaked: {json}");
    assert!(!json.contains("vm-vtt"), "raw subtitle leaked: {json}");
    assert!(!json.contains("vm-show"), "raw slug leaked: {json}");
}

#[tokio::test]
async fn nc_of_only_detail_has_no_servers_and_registers_nothing() {
    let transport = MockTransport::new(|req| {
        let path = path_of(req);
        if path.ends_with("/movie-detail/nc-of-only-fixture") {
            Some(resp(200, NC_ONLY_DETAIL))
        } else {
            None
        }
    });
    let detail = resolve::fetch_show_with(&transport, "nc-of-only-fixture", RetryPolicy::NO_DELAY)
        .await
        .expect("nc-only detail");
    assert!(
        detail.servers.is_empty(),
        "unsupported sources must leave no server"
    );
    assert!(
        detail.episodes.is_empty(),
        "unsupported sources must leave no episode"
    );

    let view = super::convert_detail(&detail);
    assert!(
        view.id.is_empty(),
        "no opaque show ID for unsupported-only detail"
    );
    assert!(view.servers.is_empty());
    assert!(view.episodes.is_empty());
    assert!(!serde_json::to_string(&view).unwrap().contains("ve3_"));
    let expected_show_id =
        crate::source_registry::opaque_token("vs3", &["show", "nc-of-only-fixture"]);
    assert!(
        crate::source_registry::source3_show_lookup(&expected_show_id).is_err(),
        "unsupported-only show must not be registered"
    );
}

#[tokio::test]
async fn malformed_or_failed_detail_does_not_leak_raw_values() {
    let transport = MockTransport::new(|_req| Some(resp(200, "{not-json")));
    let error = resolve::fetch_show_with(
        &transport,
        "bay-vien-ngoc-rong-z-kai",
        RetryPolicy::NO_DELAY,
    )
    .await
    .expect_err("malformed detail must error");
    assert_eq!(error.code, ErrorCode::ParseFailed);
    let text = error.to_string();
    assert!(!text.contains("http"));
    assert!(!text.contains("raw.invalid"));
    assert!(!text.contains("bay-vien-ngoc-rong-z-kai"));
}

// ---------------------------------------------------------------------------
// List / search
// ---------------------------------------------------------------------------

#[tokio::test]
async fn list_shows_parses_curated_movies_and_dedupes() {
    let transport = MockTransport::new(|req| {
        let path = path_of(req);
        if path.ends_with("/movies") {
            Some(resp(200, WORKER_MOVIES))
        } else {
            None
        }
    });
    let shows = resolve::list_shows_with(&transport, RetryPolicy::NO_DELAY)
        .await
        .expect("list shows");
    assert_eq!(
        shows.len(),
        2,
        "duplicate slug and invalid rows must be dropped"
    );
    assert_eq!(shows[0].raw_slug, "bay-vien-ngoc-rong-z-kai");
    assert_eq!(shows[0].title, "Bảy Viên Ngọc Rồng Z Kai");
    assert_eq!(
        shows[0].episode_badge.as_deref(),
        Some("Hoàn Tất (167/167)")
    );
    assert_eq!(shows[0].lang_badge.as_deref(), Some("Vietsub + Lồng Tiếng"));
    assert_eq!(shows[1].raw_slug, "vm-show");
    assert_eq!(shows[1].title, "Thám Tử Đã Chết (Phần 2)");

    let view = super::convert_summary(&shows[0]);
    assert!(view.id.starts_with("vs3_"));
    assert!(view.has_cover);
    let json = serde_json::to_string(&view).unwrap();
    assert_clean_dto(&json);
    assert!(!json.contains("vm-show"));
}

#[tokio::test]
async fn search_kk_verifies_detail_and_dedupes() {
    let detail_calls = std::sync::Arc::new(Mutex::new(Vec::<String>::new()));
    let detail_calls_for_transport = std::sync::Arc::clone(&detail_calls);
    let transport = MockTransport::new(move |req| {
        let path = path_of(req);
        if path.ends_with("/v1/api/tim-kiem") {
            Some(resp(200, KK_SEARCH))
        } else if let Some(slug) = path.rsplit('/').next() {
            detail_calls_for_transport
                .lock()
                .unwrap()
                .push(slug.to_string());
            match slug {
                "bay-vien-ngoc-rong-z-kai" => Some(resp(200, TARGET_DETAIL)),
                "mismatch-final" => Some(resp(200, MISMATCH_DETAIL)),
                _ => None,
            }
        } else {
            None
        }
    });
    let shows = resolve::search_shows_with(&transport, "dragon ball z kai", RetryPolicy::NO_DELAY)
        .await
        .expect("search");
    assert_eq!(
        shows.len(),
        1,
        "duplicate slug collapsed; mismatched title rejected"
    );
    assert_eq!(shows[0].raw_slug, "bay-vien-ngoc-rong-z-kai");
    assert_eq!(shows[0].title, "Bảy Viên Ngọc Rồng Z Kai");

    let calls = transport.calls();
    assert_no_origin_header(&calls);
    let detail_slugs = detail_calls.lock().unwrap().clone();
    let _ = &detail_slugs;
    assert_eq!(
        detail_slugs
            .iter()
            .filter(|s| s.as_str() == "bay-vien-ngoc-rong-z-kai")
            .count(),
        1,
        "duplicate candidate must be deduped before detail fetch"
    );
    assert!(calls
        .iter()
        .any(|r| path_of(r).ends_with("/v1/api/tim-kiem")));
    assert!(!calls.iter().any(|r| path_of(r).ends_with("/search")));
    assert!(calls.iter().all(|r| !path_of(r).contains("vsmov")));
}

#[tokio::test]
async fn search_falls_back_to_worker_search_with_title_guard() {
    let transport = MockTransport::new(|req| {
        let path = path_of(req);
        if path.ends_with("/v1/api/tim-kiem") {
            Some(resp(200, KK_SEARCH_EMPTY))
        } else if path.ends_with("/search") {
            Some(resp(200, WORKER_SEARCH))
        } else if let Some(slug) = path.rsplit('/').next() {
            match slug {
                // Worker /search suggests an NC-style slug; the detail it maps to
                // is a DIFFERENT show -> title guard must reject it.
                "nc-wrong-target" => Some(resp(200, MISMATCH_DETAIL)),
                "vm-show" => Some(resp(200, VM_DETAIL)),
                _ => None,
            }
        } else {
            None
        }
    });
    let shows = resolve::search_shows_with(&transport, "thám tử", RetryPolicy::NO_DELAY)
        .await
        .expect("fallback search");
    assert_eq!(
        shows.len(),
        1,
        "wrong-title worker candidate must be dropped"
    );
    assert_eq!(shows[0].raw_slug, "vm-show");
    assert_eq!(shows[0].title, "Thám Tử Đã Chết (Phần 2)");
    let view = super::convert_summary(&shows[0]);
    let json = serde_json::to_string(&view).unwrap();
    assert_clean_dto(&json);
    assert!(!json.contains("vm-show"));
}

#[tokio::test]
async fn search_worker_500_is_treated_as_empty() {
    let transport = MockTransport::new(|req| {
        let path = path_of(req);
        if path.ends_with("/v1/api/tim-kiem") {
            Some(resp(200, KK_SEARCH_EMPTY))
        } else if path.ends_with("/search") {
            Some(resp(500, "Internal Server Error"))
        } else {
            None
        }
    });
    let shows = resolve::search_shows_with(&transport, "no-such-show", RetryPolicy::NO_DELAY)
        .await
        .expect("worker 500 must be empty, not an error");
    assert!(shows.is_empty());
    let calls = transport.calls();
    assert_eq!(
        calls
            .iter()
            .filter(|r| path_of(r).ends_with("/search"))
            .count(),
        3,
        "retry policy attempts 1 + 2 retries then treats 500 as empty"
    );
}

#[tokio::test]
async fn search_worker_400_is_treated_as_empty() {
    let transport = MockTransport::new(|req| {
        let path = path_of(req);
        if path.ends_with("/v1/api/tim-kiem") {
            Some(resp(200, KK_SEARCH_EMPTY))
        } else if path.ends_with("/search") {
            Some(resp(400, "Bad Request"))
        } else {
            None
        }
    });
    let shows = resolve::search_shows_with(&transport, "x", RetryPolicy::NO_DELAY)
        .await
        .expect("worker 400 must be empty, not an error");
    assert!(shows.is_empty());
    assert_eq!(
        transport
            .calls()
            .iter()
            .filter(|r| path_of(r).ends_with("/search"))
            .count(),
        1,
        "400 is not retried"
    );
}

#[tokio::test]
async fn search_rejects_blank_query_before_network() {
    let transport = MockTransport::new(|_| Some(resp(200, KK_SEARCH_EMPTY)));
    let error = resolve::search_shows_with(&transport, "   ", RetryPolicy::NO_DELAY)
        .await
        .expect_err("blank query");
    assert_eq!(error.code, ErrorCode::InvalidInput);
    assert!(transport.calls().is_empty());
}

// ---------------------------------------------------------------------------
// Cover
// ---------------------------------------------------------------------------

const COVER_ID: &str = "vs3_0123456789abcdef01234567";

fn temp_cover_root(tag: &str) -> PathBuf {
    let root = std::env::temp_dir().join(format!(
        "drplay_source3_cover_test_{}_{tag}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(&root).unwrap();
    root
}

struct MockCoverFetcher {
    calls: AtomicUsize,
    response: CoverFetchResponse,
}

impl MockCoverFetcher {
    fn new(status: u16, content_length: Option<u64>, body: Vec<u8>) -> Self {
        Self {
            calls: AtomicUsize::new(0),
            response: CoverFetchResponse {
                status,
                content_type: Some("image/jpeg".to_string()),
                content_length,
                content_encoding: None,
                body,
            },
        }
    }
}

impl CoverFetcher for MockCoverFetcher {
    fn fetch(
        &self,
        _url: &str,
    ) -> Pin<Box<dyn Future<Output = Result<CoverFetchResponse, TransportError>> + Send + '_>> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        let response = self.response.clone();
        Box::pin(async move { Ok(response) })
    }
}

#[test]
fn cover_sniff_accepts_jpeg_png_webp_and_rejects_unknown() {
    assert_eq!(
        sniff_image_kind(&[0xFF, 0xD8, 0xFF, 0xE0, 1]),
        Some(ImageKind::Jpeg)
    );
    assert_eq!(
        sniff_image_kind(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 1]),
        Some(ImageKind::Png)
    );
    assert_eq!(
        sniff_image_kind(b"RIFF\x10\x00\x00\x00WEBPVP8 "),
        Some(ImageKind::Webp)
    );
    assert_eq!(sniff_image_kind(b"RIFF\x10\x00\x00\x00WAVEfmt "), None);
    assert_eq!(sniff_image_kind(b"not an image"), None);
    assert_eq!(sniff_image_kind(b""), None);
}

#[tokio::test]
async fn cover_cache_writes_once_and_rejects_invalid_or_oversize() {
    let root = temp_cover_root("once");
    let jpeg = vec![0xFF, 0xD8, 0xFF, 0xE0, 1, 2, 3, 4];
    let fetcher = MockCoverFetcher::new(200, Some(jpeg.len() as u64), jpeg.clone());
    let path = cache_cover_in(&root, &fetcher, COVER_ID, "https://raw.invalid/poster.jpg")
        .await
        .expect("cover cached");
    assert_eq!(path.extension().and_then(|e| e.to_str()), Some("jpg"));
    assert_eq!(std::fs::read(&path).unwrap(), jpeg);
    assert_eq!(fetcher.calls.load(Ordering::SeqCst), 1);

    let again = cache_cover_in(&root, &fetcher, COVER_ID, "https://raw.invalid/other.jpg")
        .await
        .expect("existing cover returned");
    assert_eq!(again, path, "existing cover is never overwritten");
    assert_eq!(
        fetcher.calls.load(Ordering::SeqCst),
        1,
        "no second network fetch"
    );

    // Magic wins over misleading extension/content-type; png/webp accepted.
    let png = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 9];
    let png_fetcher = MockCoverFetcher::new(200, None, png.clone());
    let png_id = "vs3_aaaaaaaaaaaaaaaaaaaaaaaa";
    let png_path = cache_cover_in(&root, &png_fetcher, png_id, "https://raw.invalid/x.jpg")
        .await
        .expect("png cached by magic");
    assert_eq!(png_path.extension().and_then(|e| e.to_str()), Some("png"));
    assert_eq!(std::fs::read(&png_path).unwrap(), png);
    let webp_id = "vs3_bbbbbbbbbbbbbbbbbbbbbbbb";
    let webp = b"RIFF\x10\x00\x00\x00WEBPVP8 ".to_vec();
    let webp_fetcher = MockCoverFetcher::new(200, None, webp.clone());
    let webp_path = cache_cover_in(&root, &webp_fetcher, webp_id, "https://raw.invalid/y.bin")
        .await
        .expect("webp cached by magic");
    assert_eq!(webp_path.extension().and_then(|e| e.to_str()), Some("webp"));

    // Invalid magic is rejected even when extension/content-type claim JPEG.
    let invalid = MockCoverFetcher::new(200, None, b"not an image".to_vec());
    let err = cache_cover_in(
        &root,
        &invalid,
        "vs3_cccccccccccccccccccccccc",
        "https://raw.invalid/fake.jpg",
    )
    .await
    .expect_err("invalid magic must be rejected");
    assert_eq!(err.code, ErrorCode::CoverFailed);

    // Oversize declared length is rejected before reading the body.
    let oversize = MockCoverFetcher::new(
        200,
        Some(MAX_COVER_BYTES as u64 + 1),
        vec![0xFF, 0xD8, 0xFF],
    );
    let err = cache_cover_in(
        &root,
        &oversize,
        "vs3_dddddddddddddddddddddddd",
        "https://raw.invalid/big.jpg",
    )
    .await
    .expect_err("oversize cover must be rejected");
    assert_eq!(err.code, ErrorCode::CoverFailed);

    // Oversize body without a content-length is also rejected.
    let oversize_body = MockCoverFetcher::new(200, None, vec![0xFF; MAX_COVER_BYTES + 1]);
    let err = cache_cover_in(
        &root,
        &oversize_body,
        "vs3_ffffffffffffffffffffffff",
        "https://raw.invalid/big-body.jpg",
    )
    .await
    .expect_err("oversize body must be rejected");
    assert_eq!(err.code, ErrorCode::CoverFailed);

    // 404 maps to CoverNotFound.
    let missing = MockCoverFetcher::new(404, None, Vec::new());
    let err = cache_cover_in(
        &root,
        &missing,
        "vs3_eeeeeeeeeeeeeeeeeeeeeeee",
        "https://raw.invalid/missing.webp",
    )
    .await
    .expect_err("404 must be cover_not_found");
    assert_eq!(err.code, ErrorCode::CoverNotFound);

    // Path traversal / invalid file name refused by the protocol reader.
    let bad = read_cover_from_root(&root, "..\\evil.jpg").unwrap_err();
    assert!(matches!(
        bad,
        crate::hhpanda::cover::CoverReadError::BadPath
    ));
    let (served, mime) =
        read_cover_from_root(&root, &path.to_string_lossy()).expect("valid cover read");
    assert_eq!(served, jpeg);
    assert_eq!(mime, "image/jpeg");

    let _ = std::fs::remove_dir_all(&root);
}

fn real_source3_jpeg_cover(width: u32, height: u32) -> Vec<u8> {
    let img = image::RgbImage::from_fn(width, height, |x, y| {
        image::Rgb([(x % 256) as u8, (y % 256) as u8, 120])
    });
    let mut out = Vec::new();
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 90)
        .encode_image(&image::DynamicImage::ImageRgb8(img))
        .unwrap();
    out
}

#[tokio::test]
async fn source3_cover_cache_resizes_large_image_to_thumb_and_prefers_thumb() {
    let root = temp_cover_root("resize-thumb");
    let big = real_source3_jpeg_cover(1024, 512);
    let id = "vs3_111111111111111111111111";
    let fetcher = MockCoverFetcher::new(200, Some(big.len() as u64), big.clone());
    let thumb = cache_cover_in(&root, &fetcher, id, "https://raw.invalid/big.jpg")
        .await
        .expect("large cover cached");
    assert_eq!(thumb, root.join(format!("{id}.thumb.jpg")));
    assert!(
        !root.join(format!("{id}.jpg")).exists(),
        "original must not be kept"
    );
    let bytes = std::fs::read(&thumb).expect("thumb written");
    assert_ne!(bytes, big);
    let img = image::load_from_memory(&bytes).expect("thumb is decodable");
    assert_eq!((img.width(), img.height()), (256, 128));

    let no_network = MockCoverFetcher::new(200, None, Vec::new());
    let reused = cache_cover_in(&root, &no_network, id, "https://raw.invalid/big.jpg")
        .await
        .expect("thumb reused");
    assert_eq!(reused, thumb);
    assert_eq!(no_network.calls.load(Ordering::SeqCst), 0);

    std::fs::write(root.join(format!("{id}.jpg")), &big).unwrap();
    let still_thumb = cache_cover_in(&root, &no_network, id, "https://raw.invalid/big.jpg")
        .await
        .expect("thumb preferred");
    assert_eq!(still_thumb, thumb);
    assert_eq!(no_network.calls.load(Ordering::SeqCst), 0);
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn source3_cover_cache_keeps_small_image_bytes_unchanged() {
    let root = temp_cover_root("small-unchanged");
    let small = real_source3_jpeg_cover(200, 100);
    let id = "vs3_222222222222222222222222";
    let fetcher = MockCoverFetcher::new(200, Some(small.len() as u64), small.clone());
    let path = cache_cover_in(&root, &fetcher, id, "https://raw.invalid/small.jpg")
        .await
        .expect("small cover cached");
    assert_eq!(path, root.join(format!("{id}.jpg")));
    assert_eq!(std::fs::read(&path).unwrap(), small);
    assert!(!root.join(format!("{id}.thumb.jpg")).exists());
    let _ = std::fs::remove_dir_all(&root);
}

// ---------------------------------------------------------------------------
// Live smoke (ignored; real endpoints, no raw output)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "hits live video-source-3 metadata endpoints (Worker-M + Upstream-KK)"]
async fn live_metadata_smoke() {
    let transport = super::client::ReqwestTransport::new().expect("transport");
    let retry = RetryPolicy::PRODUCTION;

    let t0 = Instant::now();
    let movies = resolve::list_shows_with(&transport, retry)
        .await
        .expect("live list shows");
    assert!(!movies.is_empty());
    println!(
        "LIVE list_shows: count={} elapsed_ms={}",
        movies.len(),
        t0.elapsed().as_millis()
    );

    let t1 = Instant::now();
    let results = resolve::search_shows_with(&transport, "dragon ball z kai", retry)
        .await
        .expect("live search");
    assert!(!results.is_empty());
    let target = results
        .iter()
        .find(|s| s.title.trim() == "Bảy Viên Ngọc Rồng Z Kai")
        .expect("target show in live search");
    println!(
        "LIVE search_shows: query=dragon ball z kai count={} elapsed_ms={}",
        results.len(),
        t1.elapsed().as_millis()
    );

    let t2 = Instant::now();
    let target_detail = resolve::fetch_show_with(&transport, &target.raw_slug, retry)
        .await
        .expect("live target detail");
    assert_eq!(target_detail.servers.len(), 2);
    assert_eq!(target_detail.servers[0].episode_count, 167);
    assert_eq!(target_detail.servers[1].episode_count, 98);
    assert!(target_detail.episodes.iter().any(|g| g.key == "11"));
    let target_view = super::convert_detail(&target_detail);
    let target_json = serde_json::to_string(&target_view).unwrap();
    assert_clean_dto(&target_json);
    println!(
        "LIVE target detail: servers={} episodes={} elapsed_ms={}",
        target_detail.servers.len(),
        target_detail.episodes.len(),
        t2.elapsed().as_millis()
    );

    let t3 = Instant::now();
    let vm_results = resolve::search_shows_with(&transport, "thám tử đã chết phần 2", retry)
        .await
        .expect("live vm search");
    let vm_target = vm_results
        .iter()
        .find(|s| s.title.contains("Thám Tử Đã Chết"))
        .expect("vm show in live search");
    let vm_detail = resolve::fetch_show_with(&transport, &vm_target.raw_slug, retry)
        .await
        .expect("live vm detail");
    let vm_group = vm_detail
        .servers
        .iter()
        .find(|g| g.kind == "wrapped_hls")
        .expect("live VM group");
    assert_eq!(vm_group.key, "vm:vietsub-1");
    assert!(vm_detail.episodes.iter().any(|g| !g.choices.is_empty()));
    let vm_view = super::convert_detail(&vm_detail);
    assert_clean_dto(&serde_json::to_string(&vm_view).unwrap());
    println!(
        "LIVE vm detail: servers={} episodes={} vm_episodes={} elapsed_ms={}",
        vm_detail.servers.len(),
        vm_detail.episodes.len(),
        vm_group.episode_count,
        t3.elapsed().as_millis()
    );

    // Cover fetch from the live poster URL into a temp dir, then clean up.
    let poster = target_detail
        .poster_url
        .as_deref()
        .expect("live target poster");
    let root = temp_cover_root("live");
    let cover = super::cover::ReqwestCoverFetcher::new().expect("live cover fetcher");
    let cover_start = Instant::now();
    let path = cache_cover_in(&root, &cover, &target_view.id, poster)
        .await
        .expect("live cover cached");
    assert!(path.is_file());
    println!(
        "LIVE cover: bytes={} elapsed_ms={}",
        std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0),
        cover_start.elapsed().as_millis()
    );
    let _ = std::fs::remove_dir_all(&root);
}

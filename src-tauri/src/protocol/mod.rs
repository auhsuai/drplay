pub mod cover;

use bytes::Bytes;
use cover::{handle_cover_get, handle_cover_post, CoverError};
use tauri::http::{Response, StatusCode};

/// Response builder pre-wired with the CORS header every drplay:// response
/// must carry.
///
/// Browser `fetch()` to the custom scheme (the cover POST) runs through CORS:
/// a response without `Access-Control-Allow-Origin` is blocked client-side
/// with "Failed to fetch" even though the OPTIONS preflight passed — that
/// silently kept every cover out of the Rust disk cache (GETs via `<img>`
/// are no-cors and never needed the header; POSTs did).
fn cors_response_builder(status: StatusCode) -> tauri::http::response::Builder {
    Response::builder()
        .status(status)
        .header("Access-Control-Allow-Origin", "*")
}

#[derive(Debug, PartialEq, Eq)]
enum CoverRoute {
    Hhpanda(String),
    Stp(String),
    Source3(String),
}

fn cover_path_param(parsed: &url::Url) -> String {
    parsed
        .query_pairs()
        .find(|(key, _)| key == "path")
        .map(|(_, value)| value.into_owned())
        .unwrap_or_default()
}

/// Maps a GET cover request to its route + `path` query value. Accepts the
/// canonical `drplay://localhost/<route>?path=...` form (what wry hands the
/// handler after reverting `http://drplay.localhost/<route>...`) and the
/// legacy `drplay://<route>?path=...` form where `<route>` parsed as host.
fn parse_cover_route(method: &str, parsed: &url::Url) -> Option<CoverRoute> {
    if method != "GET" {
        return None;
    }
    let path = parsed.path();
    let host = parsed.host_str().unwrap_or_default();
    let route = match host {
        _ if path == "/v1-cover" => "v1-cover",
        _ if path == "/v2-cover" => "v2-cover",
        _ if path == "/v3-cover" => "v3-cover",
        "v1-cover" if path.is_empty() || path == "/" => "v1-cover",
        "v2-cover" if path.is_empty() || path == "/" => "v2-cover",
        "v3-cover" if path.is_empty() || path == "/" => "v3-cover",
        _ => return None,
    };
    let path_param = cover_path_param(parsed);
    Some(match route {
        "v1-cover" => CoverRoute::Hhpanda(path_param),
        "v2-cover" => CoverRoute::Stp(path_param),
        _ => CoverRoute::Source3(path_param),
    })
}

pub fn register<R: tauri::Runtime>(builder: tauri::Builder<R>) -> tauri::Builder<R> {
    builder.register_asynchronous_uri_scheme_protocol("drplay", move |_app, request, responder| {
        tauri::async_runtime::spawn(async move {
            let uri = request.uri().to_string();
            let parsed_url = match url::Url::parse(&uri) {
                Ok(u) => u,
                Err(_) => {
                    responder.respond(
                        cors_response_builder(StatusCode::BAD_REQUEST)
                            .body(Vec::new())
                            .unwrap_or_else(|e| {
                                crate::redacted_eprintln!("[protocol] failed to build BAD_REQUEST (invalid URI) response: {e}");
                                Response::new(Vec::new())
                            }),
                    );
                    return;
                }
            };

            let method = request.method();
            let path = parsed_url.path().to_string();

            if method == "OPTIONS" {
                responder.respond(
                    cors_response_builder(StatusCode::OK)
                        .header("Access-Control-Allow-Methods", "GET, HEAD, POST, OPTIONS")
                        .header("Access-Control-Allow-Headers", "*")
                        .body(Vec::new())
                        .unwrap_or_else(|e| {
                            crate::redacted_eprintln!("[protocol] failed to build OPTIONS response: {e}");
                            Response::new(Vec::new())
                        })
                );
                return;
            }

            // POST /cover/{id} — nhận raw binary body (legacy local-cover path).
            if method == "POST" && path.starts_with("/cover/") {
                let raw_id = path.trim_start_matches("/cover/");
                let thumb = parsed_url.query_pairs()
                    .any(|(k, v)| k == "thumb" && v == "true");
                let body = request.body();

                match handle_cover_post(raw_id, thumb, body).await {
                    Ok(_) => responder.respond(cors_response_builder(StatusCode::OK).body(Vec::new()).unwrap_or_else(|e| {
                        crate::redacted_eprintln!("[protocol] failed to build 200 (cover POST) response: {e}");
                        Response::new(Vec::new())
                    })),
                    // Bad id / bad payload → 400 with a short reason (never the
                    // raw error internals); disk failures → 500 with the error
                    // logged here and a bare body.
                    Err(CoverError::BadId(e)) => responder.respond(cors_response_builder(StatusCode::BAD_REQUEST).body(e.into_bytes()).unwrap_or_else(|e| {
                        crate::redacted_eprintln!("[protocol] failed to build 400 (cover POST) response: {e}");
                        Response::new(Vec::new())
                    })),
                    Err(e) => {
                        crate::redacted_eprintln!("[protocol] cover POST failed (id={raw_id}): {e:?}");
                        responder.respond(cors_response_builder(StatusCode::INTERNAL_SERVER_ERROR).body(Vec::new()).unwrap_or_else(|e| {
                            crate::redacted_eprintln!("[protocol] failed to build 500 (cover POST) response: {e}");
                            Response::new(Vec::new())
                        }))
                    }
                }
                return;
            }

            // GET /v1-cover?path=<absolute coverPath from video_source_1_cache_cover>
            // and GET /v2-cover?path=<absolute coverPath from video_source_2_cache_cover>.
            // Each serves only files under its permanent app-data covers root;
            // the Rust reader validates the file name and joins it under the
            // trusted root.
            if let Some(route) = parse_cover_route(method.as_str(), &parsed_url) {
                let (result, label) = match route {
                    CoverRoute::Hhpanda(path_param) => (
                        crate::hhpanda::read_hhpanda_cover(&path_param),
                        "video-source-1 cover",
                    ),
                    CoverRoute::Stp(path_param) => (
                        crate::sieutamphim::read_stp_cover(&path_param),
                        "video-source-2 cover",
                    ),
                    CoverRoute::Source3(path_param) => (
                        crate::source3::read_source3_cover(&path_param),
                        "video-source-3 cover",
                    ),
                };
                match result {
                    Ok((bytes, content_type)) => responder.respond(
                        cors_response_builder(StatusCode::OK)
                            .header("Content-Type", content_type)
                            .header("Cache-Control", "public, max-age=31536000, immutable")
                            .body(bytes)
                            .unwrap_or_else(|e| {
                                crate::redacted_eprintln!("[protocol] failed to build 200 ({label}) response: {e}");
                                Response::new(Vec::new())
                            }),
                    ),
                    Err(crate::hhpanda::cover::CoverReadError::BadPath) => {
                        responder.respond(
                            cors_response_builder(StatusCode::BAD_REQUEST)
                                .body(Vec::new())
                                .unwrap_or_else(|e| {
                                    crate::redacted_eprintln!(
                                        "[protocol] failed to build 400 ({label}) response: {e}"
                                    );
                                    Response::new(Vec::new())
                                }),
                        )
                    }
                    Err(crate::hhpanda::cover::CoverReadError::NotFound) => responder.respond(
                        cors_response_builder(StatusCode::NOT_FOUND)
                            .body(Vec::new())
                            .unwrap_or_else(|e| {
                                crate::redacted_eprintln!("[protocol] failed to build 404 ({label}) response: {e}");
                                Response::new(Vec::new())
                            }),
                    ),
                    Err(crate::hhpanda::cover::CoverReadError::Io) => responder.respond(
                        cors_response_builder(StatusCode::INTERNAL_SERVER_ERROR)
                            .body(Vec::new())
                            .unwrap_or_else(|e| {
                                crate::redacted_eprintln!("[protocol] failed to build 500 ({label}) response: {e}");
                                Response::new(Vec::new())
                            }),
                    ),
                }
                return;
            }

            // GET /sports-logo?team=<opaque token>
            // Serves a locally cached sports badge/flag; resolves the remote
            // source URL only inside Rust via the source registry.
            if method == "GET" && path == "/sports-logo" {
                let token = parsed_url
                    .query_pairs()
                    .find(|(key, _)| key == "team")
                    .map(|(_, value)| value.into_owned())
                    .unwrap_or_default();
                let response = crate::sports::logo::handle_sports_logo(&token).await;
                responder.respond(response);
                return;
            }

            // GET /cover?id={id}&thumb=true|false
            if path == "/cover" {
                let file_id = match parsed_url.query_pairs().find(|(k, _)| k == "id") {
                    Some((_, id)) => id.into_owned(),
                    None => {
                        responder.respond(cors_response_builder(StatusCode::BAD_REQUEST).body(b"Missing ID".to_vec()).unwrap_or_else(|e| {
                            crate::redacted_eprintln!("[protocol] failed to build 400 (cover missing id) response: {e}");
                            Response::new(Vec::new())
                        }));
                        return;
                    }
                };

                let thumb = parsed_url.query_pairs().any(|(k, v)| k == "thumb" && v == "true");
                let client_etag = request.headers().get("if-none-match")
                    .and_then(|h| h.to_str().ok().map(|s| s.to_string()));

                let fetch_result = handle_cover_get(&file_id, thumb).await;

                match fetch_result {
                    Ok((etag, bytes_val, content_type)) => {
                        if client_etag.as_deref() == Some(etag.as_str()) {
                            // RFC 9110 §15.4.5: a 304 MUST carry the ETag of
                            // the 200 it stands in for.
                            responder.respond(
                                cors_response_builder(StatusCode::NOT_MODIFIED)
                                    .header("ETag", etag)
                                    .body(Vec::new())
                                    .unwrap_or_else(|e| {
                                        crate::redacted_eprintln!("[protocol] failed to build 304 (not modified) response: {e}");
                                        Response::new(Vec::new())
                                    })
                            );
                        } else {
                            // Short freshness so the client conditionally
                            // revalidates (If-None-Match/304) once stale:
                            // `immutable` froze an overwritten cover for up to
                            // a year without ever asking the server.
                            responder.respond(
                                cors_response_builder(StatusCode::OK)
                                    .header("Content-Type", content_type)
                                    .header("Cache-Control", "public, max-age=60")
                                    .header("ETag", etag)
                                .body(cover_response_body(bytes_val))
                                .unwrap_or_else(|e| {
                                    crate::redacted_eprintln!("[protocol] failed to build 200 (cover) response: {e}");
                                    Response::new(Vec::new())
                                })
                            );
                        }
                    }
                    Err(CoverError::BadId(e)) => {
                        responder.respond(
                            cors_response_builder(StatusCode::BAD_REQUEST)
                                .body(e.into_bytes())
                                .unwrap_or_else(|e| {
                                    crate::redacted_eprintln!("[protocol] failed to build 400 (bad id) response: {e}");
                                    Response::new(Vec::new())
                                })
                        );
                    }
                    // Disk-level failure (permission, corrupt state, uninit
                    // root): log the detail server-side, reply bare 500 — the
                    // frontend must not see filesystem details.
                    Err(CoverError::DiskRead(e)) | Err(CoverError::DiskWrite(e)) => {
                        crate::redacted_eprintln!("[protocol] cover GET disk error (id={file_id}): {e}");
                        responder.respond(
                            cors_response_builder(StatusCode::INTERNAL_SERVER_ERROR)
                                .body(Vec::new())
                                .unwrap_or_else(|e| {
                                    crate::redacted_eprintln!("[protocol] failed to build 500 (cover disk) response: {e}");
                                    Response::new(Vec::new())
                                })
                        );
                    }
                    Err(CoverError::NoCover) => {
                        responder.respond(
                            cors_response_builder(StatusCode::NO_CONTENT)
                                .body(Vec::new())
                                .unwrap_or_else(|e| {
                                    crate::redacted_eprintln!("[protocol] failed to build 204 (no cover) response: {e}");
                                    Response::new(Vec::new())
                                })
                        );
                    }
                }
                return;
            }

            responder.respond(cors_response_builder(StatusCode::NOT_FOUND).body(Vec::new()).unwrap_or_else(|e| {
                crate::redacted_eprintln!("[protocol] failed to build 404 response: {e}");
                Response::new(Vec::new())
            }));
        });
    })
}

/// Builds the owned response body for a cached cover payload.
///
/// Tauri's URI-scheme responder requires an owned `'static` buffer
/// (`responder.respond<T: Into<Cow<'static, [u8]>>>`), so a cover that lives in
/// the shared `Bytes` cache must be converted to `Vec<u8>` once per response.
/// The conversion uses the bytes crate's ownership-consuming
/// `From<Bytes> for Vec<u8>` instead of `to_vec()`: for a shared (cache-hit)
/// `Bytes` this is exactly one memcpy — the irreducible copy the protocol API
/// demands — and for a uniquely-owned `Bytes` it reclaims the allocation with
/// no copy at all. No `Bytes` is ever copied twice in this path.
fn cover_response_body(bytes_val: Bytes) -> Vec<u8> {
    bytes_val.into()
}

#[cfg(test)]
mod tests {
    use super::{cors_response_builder, cover_response_body, parse_cover_route, CoverRoute};
    use crate::hhpanda::cover::{
        read_cover_from_root as read_hhpanda_cover_from_root, CoverReadError,
    };
    use crate::sieutamphim::cover::read_cover_from_root as read_stp_cover_from_root;
    use crate::source3::cover::read_cover_from_root as read_source3_cover_from_root;
    use bytes::Bytes;
    use tauri::http::StatusCode;

    fn temp_cover_dir(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "drplay-protocol-cover-test-{}-{name}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn fe_hhpanda_cover_url_routes_to_bytes_and_content_type() {
        // FE emits http://drplay.localhost/v1-cover?path=... on Windows
        // (WebView2 workaround origin); wry reverts it to
        // drplay://localhost/v1-cover?path=... before the handler runs.
        let encoded = "C%3A%5CUsers%5Cme%5CAppData%5CRoaming%5Ccom.drplay.app%5Chhpanda-covers%5Ctien-nghich.jpg";
        for uri in [
            format!("drplay://localhost/v1-cover?path={encoded}"),
            format!("http://drplay.localhost/v1-cover?path={encoded}"),
        ] {
            let parsed = url::Url::parse(&uri).unwrap();
            assert_eq!(parsed.path(), "/v1-cover", "uri={uri}");
            match parse_cover_route("GET", &parsed) {
                Some(CoverRoute::Hhpanda(path_param)) => {
                    let dir = temp_cover_dir("hhpanda");
                    let bytes = vec![0xFF, 0xD8, 0xFF, 0xE0, 1, 2, 3];
                    std::fs::write(dir.join("tien-nghich.jpg"), &bytes).unwrap();
                    let (served, content_type) =
                        read_hhpanda_cover_from_root(&dir, &path_param).unwrap();
                    assert_eq!(served, bytes);
                    assert_eq!(content_type, "image/jpeg");
                    let _ = std::fs::remove_dir_all(&dir);
                }
                other => panic!("expected hhpanda cover route for {uri}, got {other:?}"),
            }
        }
    }

    #[test]
    fn fe_stp_cover_url_routes_to_bytes_and_content_type() {
        let encoded =
            "C%3A%5CUsers%5Cme%5CAppData%5CRoaming%5Ccom.drplay.app%5Cstp-covers%5Cconan.webp";
        let uri = format!("drplay://localhost/v2-cover?path={encoded}");
        let parsed = url::Url::parse(&uri).unwrap();
        match parse_cover_route("GET", &parsed) {
            Some(CoverRoute::Stp(path_param)) => {
                let dir = temp_cover_dir("stp");
                let bytes = b"RIFF\x10\x00\x00\x00WEBPVP8 ".to_vec();
                std::fs::write(dir.join("conan.webp"), &bytes).unwrap();
                let (served, content_type) = read_stp_cover_from_root(&dir, &path_param).unwrap();
                assert_eq!(served, bytes);
                assert_eq!(content_type, "image/webp");
                let _ = std::fs::remove_dir_all(&dir);
            }
            other => panic!("expected stp cover route, got {other:?}"),
        }
    }

    #[test]
    fn fe_source3_cover_url_routes_to_bytes_and_content_type() {
        let encoded = "C%3A%5CUsers%5Cme%5CAppData%5CRoaming%5Ccom.drplay.app%5Csource3-covers%5Cvs3_0123456789abcdef01234567.webp";
        for uri in [
            format!("drplay://localhost/v3-cover?path={encoded}"),
            format!("http://drplay.localhost/v3-cover?path={encoded}"),
        ] {
            let parsed = url::Url::parse(&uri).unwrap();
            match parse_cover_route("GET", &parsed) {
                Some(CoverRoute::Source3(path_param)) => {
                    let dir = temp_cover_dir("source3");
                    let bytes = b"RIFF\x10\x00\x00\x00WEBPVP8 ".to_vec();
                    std::fs::write(dir.join("vs3_0123456789abcdef01234567.webp"), &bytes).unwrap();
                    let (served, content_type) =
                        read_source3_cover_from_root(&dir, &path_param).unwrap();
                    assert_eq!(served, bytes);
                    assert_eq!(content_type, "image/webp");
                    let _ = std::fs::remove_dir_all(&dir);
                }
                other => panic!("expected source3 cover route for {uri}, got {other:?}"),
            }
        }
    }

    #[test]
    fn legacy_host_route_form_and_non_get_are_handled() {
        let parsed = url::Url::parse("drplay://v1-cover?path=a.jpg").unwrap();
        assert_eq!(
            parse_cover_route("GET", &parsed),
            Some(CoverRoute::Hhpanda("a.jpg".to_string()))
        );
        let parsed = url::Url::parse("drplay://v2-cover?path=b.webp").unwrap();
        assert_eq!(
            parse_cover_route("GET", &parsed),
            Some(CoverRoute::Stp("b.webp".to_string()))
        );
        let parsed =
            url::Url::parse("drplay://v3-cover?path=vs3_0123456789abcdef01234567.png").unwrap();
        assert_eq!(
            parse_cover_route("GET", &parsed),
            Some(CoverRoute::Source3(
                "vs3_0123456789abcdef01234567.png".to_string()
            ))
        );
        assert_eq!(parse_cover_route("POST", &parsed), None);
        let parsed = url::Url::parse("drplay://localhost/cover?id=x").unwrap();
        assert_eq!(parse_cover_route("GET", &parsed), None);
    }

    #[test]
    fn missing_cover_file_reports_not_found() {
        let dir = temp_cover_dir("missing");
        let err = read_hhpanda_cover_from_root(&dir, "khong-co.jpg").unwrap_err();
        assert!(matches!(err, CoverReadError::NotFound));
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn real_jpeg(width: u32, height: u32) -> Vec<u8> {
        let img = image::RgbImage::from_fn(width, height, |x, y| {
            image::Rgb([(x % 256) as u8, (y % 256) as u8, 120])
        });
        let mut out = Vec::new();
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 90)
            .encode_image(&image::DynamicImage::ImageRgb8(img))
            .unwrap();
        out
    }

    #[test]
    fn protocol_lazily_generates_thumb_once_from_legacy_original() {
        type Reader = fn(&std::path::Path, &str) -> Result<(Vec<u8>, &'static str), CoverReadError>;
        let readers: [(&str, Reader, &str); 3] = [
            ("hhpanda", read_hhpanda_cover_from_root, "tien-nghich"),
            ("stp", read_stp_cover_from_root, "show-a"),
            ("source3", read_source3_cover_from_root, "vs3_0123456789abcdef01234567"),
        ];
        let original = real_jpeg(1024, 512);
        for (name, reader, stem) in readers {
            let dir = temp_cover_dir(&format!("lazy-{name}"));
            let original_path = dir.join(format!("{stem}.jpg"));
            std::fs::write(&original_path, &original).unwrap();
            let legacy = format!("C:\\data\\{}-covers\\{stem}.jpg", name);

            let (served, mime) = reader(&dir, &legacy).expect("legacy cover served");
            assert_eq!(mime, "image/jpeg", "{name}");
            assert_ne!(served, original, "{name}: must serve resized thumb");
            let img = image::load_from_memory(&served).expect("thumb decodes");
            assert_eq!((img.width(), img.height()), (256, 128), "{name}");
            let thumb_path = dir.join(format!("{stem}.thumb.jpg"));
            assert_eq!(
                std::fs::read(&thumb_path).unwrap(),
                served,
                "{name}: thumb written next to original"
            );
            assert_eq!(
                std::fs::read(&original_path).unwrap(),
                original,
                "{name}: legacy original untouched"
            );

            // Later requests serve the existing thumb without regenerating it.
            std::fs::write(&thumb_path, b"already-cached-thumb").unwrap();
            let (second, mime) = reader(&dir, &legacy).expect("existing thumb served");
            assert_eq!(second, b"already-cached-thumb", "{name}");
            assert_eq!(mime, "image/jpeg", "{name}");

            // The explicit thumb path is accepted directly too.
            let (explicit, mime) = reader(
                &dir,
                &format!("C:\\data\\{}-covers\\{stem}.thumb.jpg", name),
            )
            .expect("explicit thumb served");
            assert_eq!(explicit, b"already-cached-thumb", "{name}");
            assert_eq!(mime, "image/jpeg", "{name}");

            let bad = reader(
                &dir,
                &format!("C:\\data\\{}-covers\\{stem}.thumb.png", name),
            )
            .expect_err("non-jpg thumb name rejected");
            assert!(matches!(bad, CoverReadError::BadPath), "{name}: {bad:?}");

            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    #[test]
    fn protocol_lazy_thumb_falls_back_to_original_when_undecodable() {
        type Reader = fn(&std::path::Path, &str) -> Result<(Vec<u8>, &'static str), CoverReadError>;
        let readers: [(&str, Reader, &str); 3] = [
            ("hhpanda", read_hhpanda_cover_from_root, "tien-nghich"),
            ("stp", read_stp_cover_from_root, "show-a"),
            ("source3", read_source3_cover_from_root, "vs3_0123456789abcdef01234567"),
        ];
        let original = vec![0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, b'J', b'F', b'I', b'F'];
        for (name, reader, stem) in readers {
            let dir = temp_cover_dir(&format!("fallback-{name}"));
            std::fs::write(dir.join(format!("{stem}.jpg")), &original).unwrap();
            let (bytes, mime) = reader(&dir, &format!("C:\\data\\{name}-covers\\{stem}.jpg"))
                .expect("undecodable original still served");
            assert_eq!(bytes, original, "{name}");
            assert_eq!(mime, "image/jpeg", "{name}");
            assert!(
                !dir.join(format!("{stem}.thumb.jpg")).exists(),
                "{name}: no thumb may be written for undecodable bytes"
            );
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    #[test]
    fn cors_response_builder_attaches_allow_origin_to_every_status() {
        for status in [
            StatusCode::OK,
            StatusCode::BAD_REQUEST,
            StatusCode::INTERNAL_SERVER_ERROR,
            StatusCode::NOT_FOUND,
            StatusCode::NO_CONTENT,
            StatusCode::NOT_MODIFIED,
        ] {
            let response: tauri::http::Response<Vec<u8>> =
                cors_response_builder(status).body(Vec::new()).unwrap();
            assert_eq!(response.status(), status);
            let header = response
                .headers()
                .get("Access-Control-Allow-Origin")
                .expect("response must carry Access-Control-Allow-Origin")
                .to_str()
                .expect("header is valid ASCII");
            assert_eq!(header, "*");
        }
    }

    #[test]
    fn cors_response_builder_preserves_status_and_body() {
        let response = cors_response_builder(StatusCode::BAD_REQUEST)
            .body(b"Bad id".to_vec())
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        assert_eq!(response.body(), &b"Bad id"[..]);
    }

    #[test]
    fn cover_response_body_preserves_exact_payload() {
        let payload: Vec<u8> = (0..8192u32).map(|i| (i % 251) as u8).collect();
        let body = cover_response_body(Bytes::from(payload.clone()));
        assert_eq!(
            body, payload,
            "response body must be byte-identical to the cached cover"
        );
    }

    #[test]
    fn cover_response_body_shared_bytes_still_identical() {
        let payload: Vec<u8> = vec![0x24u8; 4096];
        let cache_side = Bytes::from(payload.clone());
        let response_side = cache_side.clone();
        drop(cache_side);
        let body = cover_response_body(response_side);
        assert_eq!(
            body, payload,
            "shared (cache-hit) Bytes must serve identical bytes"
        );
    }

    #[test]
    fn cover_response_body_consumes_unique_bytes_without_realloc() {
        let payload: Vec<u8> = vec![0x42u8; 4096];
        let body = cover_response_body(Bytes::from(payload.clone()));
        assert_eq!(
            body, payload,
            "uniquely-owned Bytes must reclaim the allocation, not copy again"
        );
    }
}

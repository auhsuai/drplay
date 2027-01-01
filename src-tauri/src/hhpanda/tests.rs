//! Offline tests for the HHPanda resolver (plus `#[ignore]` live tests).
//!
//! Fixtures under `tests/fixtures/` were captured from the live site on
//! 2026-12-28: live-search HTML, show-page excerpt, player.php iframes,
//! Secure Player embed HTML, and the raw encrypted playback responses with
//! the fixed client keypair metadata needed to decrypt them deterministically.

use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::pin::Pin;
use std::sync::Mutex;

use serde_json::{json, Value};

use super::client::{
    send_with_retry, HhpandaTransport, HttpRequest, HttpResponse, RetryPolicy, TransportError,
    TransportErrorKind,
};
use super::crypto::{
    b64url_decode, b64url_encode, derive_session_keys, open_playback, open_with_key, random_iv,
    seal_report, seal_with_key, ClientKey, PLAYBACK_REPORT,
};
use super::error::{ErrorCode, HhpandaError};
use super::parse::{
    normalize_show_slug_or_url, parse_embed_page, parse_live_search, parse_player_embed_url,
    parse_show_page, parse_wp_rest_posts,
};
use super::resolve::{
    build_result, fetch_show_with, fetch_updates_with, fetch_updates_with_limits, list_shows_with,
    list_shows_with_limits, resolve_stream_with, search_shows_with, ADMIN_AJAX_URL,
    PLAYBACK_API_URL, PLAYER_PHP_URL, REFERER_BASE, WP_REST_POSTS_URL,
};
use super::types::{HhpandaEpisode, HhpandaShowSummary};
use super::{video_source_1_list_shows, video_source_1_search_shows};

const SEARCH_HTML: &str = include_str!("tests/fixtures/search_tien_nghich.html");
const SHOW_HTML: &str = include_str!("tests/fixtures/show_tien_nghich_excerpt.html");
const WP_REST_JSON: &str = include_str!("tests/fixtures/wp_rest_tien_nghich.json");
const WP_REST_LIST_THUMBNAILS_JSON: &str =
    include_str!("tests/fixtures/wp_rest_list_thumbnails.json");
const WP_REST_UPDATES_JSON: &str = include_str!("tests/fixtures/wp_rest_updates.json");
const PLAYER_PRO_HTML: &str = include_str!("tests/fixtures/player_pro.html");
const PLAYER_EMPTY_HTML: &str = include_str!("tests/fixtures/player_empty_qtype.html");
const PLAYER_NOT_FOUND_HTML: &str = include_str!("tests/fixtures/player_notfound.html");
const EMBED_PRO_HTML: &str = include_str!("tests/fixtures/embed_pro.html");
const EMBED_TIKTIK_HTML: &str = include_str!("tests/fixtures/embed_tiktik.html");
const PLAYBACK_PRO_ENC: &[u8] = include_bytes!("tests/fixtures/playback_pro.enc");
const PLAYBACK_TIKTIK_ENC: &[u8] = include_bytes!("tests/fixtures/playback_tiktik.enc");
const PLAYBACK_NATIVE_ENC: &[u8] = include_bytes!("tests/fixtures/playback_native.enc");
const META_PRO_JSON: &str = include_str!("tests/fixtures/meta_pro.json");
const META_TIKTIK_JSON: &str = include_str!("tests/fixtures/meta_tiktik.json");
const META_NATIVE_JSON: &str = include_str!("tests/fixtures/meta_native.json");

const TEST_NO_DELAY: RetryPolicy = RetryPolicy::NO_DELAY;
const TEST_VIDEO_PRO: &str = "sPAHIrPz";
const TEST_VIDEO_4K: &str = "LBC1tPvK";

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

fn hex_to_bytes(hex: &str) -> Vec<u8> {
    assert!(hex.len() % 2 == 0, "hex length must be even");
    (0..hex.len() / 2)
        .map(|index| u8::from_str_radix(&hex[index * 2..index * 2 + 2], 16).expect("valid hex"))
        .collect()
}

fn meta_field<'a>(meta_json: &'a Value, key: &str) -> &'a str {
    meta_json[key].as_str().expect("fixture meta field")
}

fn open_real_capture(
    meta_json: &str,
    encrypted: &[u8],
    aad: &[u8],
) -> Result<Vec<u8>, HhpandaError> {
    let meta: Value = serde_json::from_str(meta_json).expect("valid fixture meta json");
    let shared_vec = hex_to_bytes(meta_field(&meta, "shared_secret_hex"));
    let shared: [u8; 32] = shared_vec.try_into().expect("32-byte shared secret");
    let client_pub = hex_to_bytes(meta_field(&meta, "client_public_key_raw_hex"));
    let server_pub =
        b64url_decode(meta_field(&meta, "server_public_key_b64")).expect("server key b64");
    let keys = derive_session_keys(&shared, &client_pub, &server_pub)?;
    open_playback(&keys, encrypted, aad)
}

fn gzip_bytes(data: &[u8]) -> Vec<u8> {
    use flate2::write::GzEncoder;
    use flate2::Compression;
    use std::io::Write;

    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    encoder.write_all(data).expect("gzip write");
    encoder.finish().expect("gzip finish")
}

fn http_ok(body: impl Into<Vec<u8>>) -> Result<HttpResponse, TransportError> {
    Ok(HttpResponse {
        status: 200,
        body: body.into(),
        headers: Vec::new(),
    })
}

fn http_ok_with_headers(
    body: impl Into<Vec<u8>>,
    headers: Vec<(String, String)>,
) -> Result<HttpResponse, TransportError> {
    Ok(HttpResponse {
        status: 200,
        body: body.into(),
        headers,
    })
}

fn http_status(status: u16, body: &str) -> Result<HttpResponse, TransportError> {
    Ok(HttpResponse {
        status,
        body: body.as_bytes().to_vec(),
        headers: Vec::new(),
    })
}

// ---------------------------------------------------------------------------
// Scripted transport (search / fetch / retry tests)
// ---------------------------------------------------------------------------

struct ScriptedTransport {
    plan: Mutex<VecDeque<Result<HttpResponse, TransportError>>>,
    requests: Mutex<Vec<HttpRequest>>,
}

impl ScriptedTransport {
    fn new(plan: Vec<Result<HttpResponse, TransportError>>) -> Self {
        Self {
            plan: Mutex::new(plan.into()),
            requests: Mutex::new(Vec::new()),
        }
    }

    fn requests(&self) -> Vec<HttpRequest> {
        self.requests.lock().expect("requests lock").clone()
    }
}

impl HhpandaTransport for ScriptedTransport {
    fn send(
        &self,
        req: HttpRequest,
    ) -> Pin<Box<dyn Future<Output = Result<HttpResponse, TransportError>> + Send + '_>> {
        self.requests.lock().expect("requests lock").push(req);
        let next = self
            .plan
            .lock()
            .expect("plan lock")
            .pop_front()
            .expect("unexpected network request: scripted plan is empty");
        Box::pin(async move { next })
    }
}

// ---------------------------------------------------------------------------
// Parse tests
// ---------------------------------------------------------------------------

#[test]
fn live_search_fixture_parses_in_order_with_fields() {
    let items = parse_live_search(SEARCH_HTML);
    assert_eq!(items.len(), 3, "fixture has three live-search results");
    assert_eq!(items[0].slug, "tien-nghich");
    assert_eq!(items[0].title, "Tiên Nghịch");
    assert_eq!(items[0].url, "https://hhpanda.st/tien-nghich");
    assert_eq!(items[0].en_name.as_deref(), Some("Xian Ni"));
    assert_eq!(items[0].post_id, None);
    assert!(items[0]
        .thumbnail
        .as_deref()
        .expect("thumbnail from img src")
        .contains("tien-nghich-5-300x450.webp"));
    assert_eq!(items[1].slug, "tien-nghich-movie-thi-tien-chi-chien");
    assert!(items[1].title.starts_with("Tiên Nghịch Movie"));
    assert_eq!(items[2].slug, "tien-nghich-than-lam-chi-chien");
}

#[test]
fn live_search_dedupes_by_slug_keeping_first() {
    let html = r#"
        <li class="exact_result"><a href="https://hhpanda.st/dau-pha" title="Đấu Phá"><div class="halim_list_item"><span class="label">Đấu Phá</span></div></a></li>
        <li class="exact_result"><a href="https://hhpanda.st/khac" title="Khác"><div class="halim_list_item"><span class="label">Khác</span></div></a></li>
        <li class="exact_result"><a href="https://hhpanda.st/dau-pha/" title="Đấu Phá (dup)"><div class="halim_list_item"><span class="label">Đấu Phá (dup)</span></div></a></li>
    "#;
    let items = parse_live_search(html);
    assert_eq!(items.len(), 2);
    assert_eq!(items[0].slug, "dau-pha");
    assert_eq!(items[0].title, "Đấu Phá");
    assert_eq!(items[1].slug, "khac");
}

#[test]
fn wp_rest_fixture_parses_entries() {
    let items = parse_wp_rest_posts(WP_REST_JSON).expect("valid wp rest payload");
    assert_eq!(items.len(), 16);
    assert_eq!(items[0].slug, "tien-nghich-movie-thi-tien-chi-chien");
    assert_eq!(items[0].post_id, Some(17625));
    assert!(items[0].title.starts_with("Tiên Nghịch Movie"));
    assert!(items.iter().any(|item| item.slug == "thai-co-than-ton"));
    assert!(parse_wp_rest_posts("[]").expect("empty array").is_empty());
    let err = parse_wp_rest_posts("not json").expect_err("invalid json must fail");
    assert_eq!(err.code, ErrorCode::ParseFailed);
}

#[test]
fn show_fixture_parses_all_episodes_both_servers() {
    let parsed = parse_show_page(SHOW_HTML);
    assert_eq!(parsed.title.as_deref(), Some("Tiên Nghịch"));
    let episodes = parsed.episodes;
    assert_eq!(episodes.len(), 6);
    let keys: Vec<(&str, u8)> = episodes
        .iter()
        .map(|episode| (episode.ep.as_str(), episode.sv))
        .collect();
    assert_eq!(
        keys,
        vec![
            ("tap-173", 1),
            ("tap-172", 1),
            ("tap-171", 1),
            ("tap-173", 2),
            ("tap-172", 2),
            ("tap-171", 2),
        ]
    );
    assert_eq!(episodes[0].post_id, "59");
    assert_eq!(
        episodes[0].href,
        "https://hhpanda.st/watch-tien-nghich/tap-173-sv1.html"
    );
    assert_eq!(episodes[0].label.as_deref(), Some("Tập 173"));
    // Attributes split across lines (real page markup for sv2).
    assert_eq!(
        episodes[3].href,
        "https://hhpanda.st/watch-tien-nghich/tap-173-sv2.html"
    );
    assert_eq!(episodes[3].label.as_deref(), Some("Tập 173"));
}

#[test]
fn show_parse_dedupes_ep_sv_and_skips_invalid_sv() {
    let html = r#"
        <h1> Phim   Thử </h1>
        <a data-post-id="1" data-ep="tap-2" data-sv="1" href="https://hhpanda.st/watch-x/tap-2-sv1.html" title="Tập 2">Tập 2</a>
        <a data-post-id="1" data-ep="tap-2" data-sv="1" href="https://hhpanda.st/watch-x/tap-2-sv1-dup.html" title="Dup">Dup</a>
        <a data-post-id="1" data-ep="tap-1" data-sv="1" href="https://hhpanda.st/watch-x/tap-1-sv1.html">Tập 1</a>
        <a data-post-id="1" data-ep="tap-3" data-sv="9" href="https://hhpanda.st/watch-x/tap-3-sv9.html">Bad sv</a>
        <a data-post-id="1" data-ep="tap-1" data-sv="2" href="https://hhpanda.st/watch-x/tap-1-sv2.html"></a>
        <a href="https://hhpanda.st/other" title="not an episode">Other</a>
    "#;
    let parsed = parse_show_page(html);
    assert_eq!(parsed.title.as_deref(), Some("Phim Thử"));
    assert_eq!(parsed.episodes.len(), 3);
    assert_eq!(
        parsed.episodes[0].href,
        "https://hhpanda.st/watch-x/tap-2-sv1.html"
    );
    assert_eq!(parsed.episodes[1].ep, "tap-1");
    assert_eq!(parsed.episodes[1].label.as_deref(), Some("Tập 1"));
    assert_eq!(parsed.episodes[2].sv, 2);
    assert_eq!(parsed.episodes[2].label, None);
}

#[test]
fn wp_rest_thumbnail_comes_from_yoast_og_image_and_host_is_allowlisted() {
    let items =
        parse_wp_rest_posts(WP_REST_LIST_THUMBNAILS_JSON).expect("live captured list payload");
    assert_eq!(items.len(), 2);
    assert_eq!(
        items[0].thumbnail.as_deref(),
        Some("https://hhpanda.st/wp-content/uploads/2026/12/Van-Tuong-Chi-Vuong.jpg")
    );
    assert_eq!(
        items[1].thumbnail.as_deref(),
        Some("https://hhpanda.st/wp-content/uploads/2026/12/Tam-The-Binh-Hanh-Chi-Canh-scaled.jpg")
    );

    let json = r#"[
      {"id":1,"link":"https://hhpanda.st/ok","title":{"rendered":"OK"},
       "yoast_head_json":{"og_image":[{"url":"https://hhpanda.st/wp-content/uploads/a.jpg?x=1"}]}},
      {"id":2,"link":"https://hhpanda.st/http","title":{"rendered":"HTTP"},
       "yoast_head_json":{"og_image":[{"url":"http://hhpanda.st/a.jpg"}]}},
      {"id":3,"link":"https://hhpanda.st/evil","title":{"rendered":"Evil"},
       "yoast_head_json":{"og_image":[{"url":"https://evil.example/a.jpg"}]}},
      {"id":4,"link":"https://hhpanda.st/port","title":{"rendered":"Port"},
       "yoast_head_json":{"og_image":[{"url":"https://hhpanda.st:8443/a.jpg"}]}},
      {"id":5,"link":"https://hhpanda.st/missing","title":{"rendered":"Missing"}}
    ]"#;
    let items = parse_wp_rest_posts(json).expect("inline payload");
    assert_eq!(
        items[0].thumbnail.as_deref(),
        Some("https://hhpanda.st/wp-content/uploads/a.jpg?x=1")
    );
    for item in &items[1..] {
        assert_eq!(item.thumbnail, None, "slug={}", item.slug);
    }
}

#[test]
fn show_page_parses_og_image_and_falls_back_to_poster_img() {
    let html = r#"<html><head>
        <meta property="og:image" content="https://hhpanda.st/wp-content/uploads/2024/10/tien-nghich-5.png" />
        </head><body><h1>Tiên Nghịch</h1></body></html>"#;
    assert_eq!(
        parse_show_page(html).thumbnail.as_deref(),
        Some("https://hhpanda.st/wp-content/uploads/2024/10/tien-nghich-5.png")
    );

    let poster_html = r#"<html><body><h1>Phim</h1>
        <img width="300" height="450" src="https://hhpanda.st/wp-content/uploads/poster.webp"
             class="film-poster-img wp-post-image img-responsive" /></body></html>"#;
    assert_eq!(
        parse_show_page(poster_html).thumbnail.as_deref(),
        Some("https://hhpanda.st/wp-content/uploads/poster.webp")
    );

    let bad_html = r#"<html><head>
        <meta property="og:image" content="https://evil.example/x.jpg" />
        </head><body><img src="http://hhpanda.st/poster.jpg" class="film-poster-img wp-post-image" /></body></html>"#;
    assert_eq!(parse_show_page(bad_html).thumbnail, None);
}

#[test]
fn show_without_episodes_returns_empty_list_with_title() {
    let html = "<html><head><title>x</title></head><body><h1>Pháp Tướng</h1></body></html>";
    let parsed = parse_show_page(html);
    assert_eq!(parsed.title.as_deref(), Some("Pháp Tướng"));
    assert!(parsed.episodes.is_empty());
}

#[test]
fn slug_or_url_normalization_accepts_slug_and_site_url() {
    assert_eq!(
        normalize_show_slug_or_url("tien-nghich").unwrap(),
        "tien-nghich"
    );
    assert_eq!(
        normalize_show_slug_or_url("  tien-nghich/ ").unwrap(),
        "tien-nghich"
    );
    assert_eq!(
        normalize_show_slug_or_url("https://hhpanda.st/tien-nghich").unwrap(),
        "tien-nghich"
    );
    assert_eq!(
        normalize_show_slug_or_url("https://hhpanda.st/tien-nghich/").unwrap(),
        "tien-nghich"
    );
    assert_eq!(
        normalize_show_slug_or_url("http://hhpanda.st/tien-nghich").unwrap(),
        "tien-nghich"
    );
    assert_eq!(
        normalize_show_slug_or_url("https://www.hhpanda.st/tien-nghich").unwrap(),
        "tien-nghich"
    );
}

#[test]
fn slug_or_url_normalization_rejects_foreign_or_nested_inputs() {
    let bad_inputs = [
        "",
        "   ",
        "https://evil.com/tien-nghich",
        "https://hhpanda.st.evil.com/tien-nghich",
        "https://hhpanda.st/watch-tien-nghich/tap-173-sv1.html",
        "tien-nghich/tap-173-sv1.html",
        "..",
        ".",
        "https://hhpanda.st/",
        "https://hhpanda.st",
        "tien nghich",
        "https://hhpanda.st:8443/tien-nghich",
        "https://user@hhpanda.st/tien-nghich",
        "https://hhpanda.st/tien-nghich?x=1",
        "https://hhpanda.st/tien-nghich#top",
        "https://hhpanda.st/ti%E1%BA%BFn",
    ];
    for input in bad_inputs {
        let result = normalize_show_slug_or_url(input);
        assert!(
            result.is_err(),
            "input {input:?} must be rejected, got {result:?}"
        );
    }
}

#[test]
fn player_fixture_extracts_validated_embed_url() {
    let embed = parse_player_embed_url(PLAYER_PRO_HTML).expect("iframe src");
    assert_eq!(embed, "https://streamfree.vip/embed/v/sPAHIrPz");
}

#[test]
fn player_not_found_and_empty_bodies_are_rejected() {
    let not_found = parse_player_embed_url(PLAYER_NOT_FOUND_HTML).expect_err("not-found.jpg");
    assert_eq!(not_found.code, ErrorCode::PlayerFailed);
    let empty = parse_player_embed_url(PLAYER_EMPTY_HTML).expect_err("empty body");
    assert_eq!(empty.code, ErrorCode::PlayerFailed);
    let blank = parse_player_embed_url("   \n").expect_err("blank body");
    assert_eq!(blank.code, ErrorCode::PlayerFailed);
}

#[test]
fn player_rejects_foreign_embed_host_and_empty_id() {
    for body in [
        r#"<iframe src="https://evil.example/embed/v/abc"></iframe>"#,
        r#"<iframe src="http://streamfree.vip/embed/v/abc"></iframe>"#,
        r#"<iframe src="https://streamfree.vip/embed/v/"></iframe>"#,
        r#"<iframe src="https://streamfree.vip/embed/v/abc/extra"></iframe>"#,
        r#"<iframe src="https://streamfree.vip/other/v/abc"></iframe>"#,
        r#"<iframe class="x"></iframe>"#,
    ] {
        let error = parse_player_embed_url(body).expect_err("bad iframe must fail");
        assert_eq!(error.code, ErrorCode::PlayerFailed, "body={body}");
    }
}

#[test]
fn embed_fixture_parses_key_and_meta() {
    let meta_pro = serde_json::from_str::<Value>(META_PRO_JSON).unwrap();
    let embed = parse_embed_page(EMBED_PRO_HTML).expect("pro embed meta");
    assert_eq!(
        embed.server_public_key_b64,
        meta_field(&meta_pro, "server_public_key_b64")
    );
    assert_eq!(embed.video_id, TEST_VIDEO_PRO);
    assert_eq!(embed.pass, meta_field(&meta_pro, "pass"));
    assert_eq!(embed.source, "b2");

    let meta_tiktik = serde_json::from_str::<Value>(META_TIKTIK_JSON).unwrap();
    let embed_tiktik = parse_embed_page(EMBED_TIKTIK_HTML).expect("tiktik embed meta");
    assert_eq!(
        embed_tiktik.server_public_key_b64,
        meta_field(&meta_tiktik, "server_public_key_b64")
    );
    assert_eq!(embed_tiktik.video_id, TEST_VIDEO_PRO);
    assert_eq!(embed_tiktik.source, "tiktok");

    let missing = parse_embed_page("<html><head></head><body></body></html>").expect_err("no meta");
    assert_eq!(missing.code, ErrorCode::EmbedFailed);
}

// ---------------------------------------------------------------------------
// Crypto tests
// ---------------------------------------------------------------------------

#[test]
fn client_key_generates_uncompressed_p256_public_key() {
    let key = ClientKey::generate().expect("generate key");
    let raw = key.public_raw();
    assert_eq!(raw.len(), 65);
    assert_eq!(raw[0], 0x04);
    let other = ClientKey::generate().expect("generate second key");
    assert_ne!(key.public_raw(), other.public_raw());
}

#[test]
fn ecdh_shared_secret_matches_between_two_ring_keys() {
    let client = ClientKey::generate().expect("client key");
    let client_pub = client.public_raw().to_vec();
    let server = ClientKey::generate().expect("server key");
    let server_pub = server.public_raw().to_vec();
    let shared_client = client.derive_shared(&server_pub).expect("client derive");
    let shared_server = server.derive_shared(&client_pub).expect("server derive");
    assert_eq!(shared_client, shared_server);

    let keys = derive_session_keys(&shared_client, &client_pub, &server_pub).expect("hkdf");
    assert_ne!(keys.report, keys.answer);
    assert_ne!(keys.report, shared_client);
}

#[test]
fn real_capture_pro_decrypts_to_mse_payload() {
    let meta: Value = serde_json::from_str(META_PRO_JSON).unwrap();
    let video_id = meta_field(&meta, "video_id");
    let plaintext = open_real_capture(META_PRO_JSON, PLAYBACK_PRO_ENC, video_id.as_bytes())
        .expect("decrypt real mse capture");
    let result = build_result(
        "https://streamfree.vip/embed/v/sPAHIrPz",
        "b2",
        video_id,
        "pro",
        1,
        &plaintext,
    )
    .expect("parse real mse payload");
    assert_eq!(result.engine, "mse");
    assert_eq!(result.qtype, "pro");
    assert_eq!(result.sv, 1);
    assert_eq!(result.video_id, TEST_VIDEO_PRO);
    assert_eq!(result.source.as_deref(), Some("b2"));
    assert_eq!(result.title.as_deref(), Some("tn173.muxed"));
    assert_eq!(
        result.provider_id.as_deref(),
        Some("308d898613af19819db50d17")
    );
    assert!(result.has_hls);
    assert_eq!(result.intro_secs, Some(json!(129)));
    assert_eq!(result.outro_secs, None);
    assert_eq!(result.playlists.len(), 2);
    let master = result.master.clone().expect("master path");
    let master_text = result
        .playlists
        .get(&master)
        .expect("master playlist present");
    assert!(master_text.starts_with("#EXTM3U"));
    assert!(result
        .playlists
        .values()
        .any(|text| text.contains("https://photos.donghuavip13.com/sPAHIrPz/")));
    assert_eq!(result.keys, json!({}));
    assert_eq!(result.replicas, json!([]));
    assert!(result.parts.is_empty());
    assert_eq!(result.square_pixels, None);
}

#[test]
fn real_capture_tiktik_decrypts_to_parts_payload() {
    let meta: Value = serde_json::from_str(META_TIKTIK_JSON).unwrap();
    let video_id = meta_field(&meta, "video_id");
    let plaintext = open_real_capture(META_TIKTIK_JSON, PLAYBACK_TIKTIK_ENC, video_id.as_bytes())
        .expect("decrypt real parts capture");
    let result = build_result(
        "https://streamfree.vip/embed/vt/sPAHIrPz",
        "tiktok",
        video_id,
        "tiktik",
        1,
        &plaintext,
    )
    .expect("parse real parts payload");
    assert_eq!(result.engine, "parts");
    assert_eq!(result.qtype, "tiktik");
    assert_eq!(result.title.as_deref(), Some("tn173.muxed"));
    assert_eq!(result.provider_id.as_deref(), Some("tiktok-vod"));
    assert!(!result.has_hls);
    assert_eq!(result.square_pixels, Some(true));
    assert_eq!(result.parts.len(), 5);
    for part in &result.parts {
        assert!(part.url.starts_with("https://v"), "url={}", part.url);
        assert!(part.url.contains(".tiktokcdn.com/"));
        assert!(!part.upload_id.is_empty());
    }
    assert!(result.playlists.is_empty());
    assert_eq!(result.keys, json!({}));
}

#[test]
fn real_capture_native_decrypts_to_native_payload() {
    let meta: Value = serde_json::from_str(META_NATIVE_JSON).unwrap();
    let video_id = meta_field(&meta, "video_id");
    let plaintext = open_real_capture(META_NATIVE_JSON, PLAYBACK_NATIVE_ENC, video_id.as_bytes())
        .expect("decrypt real native capture");
    let result = build_result(
        "https://streamfree.vip/embed/v/sPAHIrPz",
        "b2",
        video_id,
        "pro",
        1,
        &plaintext,
    )
    .expect("parse real native payload");
    assert_eq!(result.engine, "native");
    assert_eq!(result.playlists.len(), 2);
    assert!(result.has_hls);
    assert!(result.parts.is_empty());
}

#[test]
fn decrypt_with_wrong_aad_fails() {
    let error = open_real_capture(META_PRO_JSON, PLAYBACK_PRO_ENC, b"wrong-video-id")
        .expect_err("wrong AAD must fail authentication");
    assert_eq!(error.code, ErrorCode::DecryptFailed);
}

#[test]
fn seal_and_open_roundtrip_with_and_without_gzip() {
    let client = ClientKey::generate().expect("client key");
    let client_pub = client.public_raw().to_vec();
    let server = ClientKey::generate().expect("server key");
    let server_pub = server.public_raw().to_vec();
    let shared = client.derive_shared(&server_pub).expect("shared");
    let keys = derive_session_keys(&shared, &client_pub, &server_pub).expect("keys");
    let aad = b"videoX";
    let iv = [9u8; 12];

    let sealed_report = seal_report(&keys, &iv, PLAYBACK_REPORT, aad).expect("seal report");
    assert_eq!(
        open_with_key(&keys.report, &sealed_report, aad).expect("open report"),
        PLAYBACK_REPORT
    );
    assert_eq!(
        open_with_key(&keys.report, &sealed_report, b"other")
            .expect_err("wrong aad")
            .code,
        ErrorCode::DecryptFailed
    );

    let payload = br#"{"engine":"parts","parts":[["https://cdn.example/a.mp4","u1"]]}"#;
    let sealed_plain = seal_with_key(&keys.answer, &iv, payload, aad).expect("seal plain");
    assert_eq!(
        open_playback(&keys, &sealed_plain, aad).expect("open plain"),
        payload
    );

    let gz = gzip_bytes(payload);
    assert_eq!(&gz[..2], &[0x1f, 0x8b]);
    let sealed_gz = seal_with_key(&keys.answer, &iv, &gz, aad).expect("seal gzip");
    assert_eq!(
        open_playback(&keys, &sealed_gz, aad).expect("open gzip"),
        payload
    );

    let iv_random = random_iv().expect("random iv");
    assert_eq!(iv_random.len(), 12);
}

#[test]
fn malformed_sealed_payload_fails() {
    let client = ClientKey::generate().expect("client key");
    let client_pub = client.public_raw().to_vec();
    let server = ClientKey::generate().expect("server key");
    let server_pub = server.public_raw().to_vec();
    let shared = client.derive_shared(&server_pub).expect("shared");
    let keys = derive_session_keys(&shared, &client_pub, &server_pub).expect("keys");
    for bad in [&b""[..], &b"short"[..], &[0u8; 27][..]] {
        let error = open_playback(&keys, bad, b"x").expect_err("short payload must fail");
        assert_eq!(error.code, ErrorCode::DecryptFailed);
    }
    let mut garbage = vec![0u8; 12];
    garbage.extend_from_slice(&[0u8; 32]);
    let error = open_playback(&keys, &garbage, b"x").expect_err("garbage must fail");
    assert_eq!(error.code, ErrorCode::DecryptFailed);
}

#[test]
fn b64url_helpers_roundtrip_without_padding() {
    let raw = vec![0xfb, 0xff, 0x00, 0x01, 0x02];
    let encoded = b64url_encode(&raw);
    assert!(!encoded.contains('='));
    assert!(!encoded.contains('+'));
    assert!(!encoded.contains('/'));
    assert_eq!(b64url_decode(&encoded).expect("decode"), raw);
    assert!(b64url_decode("!!!not-base64!!!").is_err());
}

// ---------------------------------------------------------------------------
// build_result validation tests
// ---------------------------------------------------------------------------

#[test]
fn build_result_rejects_unknown_engine_and_missing_transport_fields() {
    let unknown = build_result(
        "https://streamfree.vip/embed/v/x",
        "b2",
        "x",
        "pro",
        1,
        br#"{"engine":"dash"}"#,
    )
    .expect_err("unknown engine");
    assert_eq!(unknown.code, ErrorCode::ParseFailed);

    let parts_empty = build_result(
        "https://streamfree.vip/embed/v/x",
        "b2",
        "x",
        "tiktik",
        1,
        br#"{"engine":"parts","parts":[]}"#,
    )
    .expect_err("parts without parts");
    assert_eq!(parts_empty.code, ErrorCode::ParseFailed);

    let mse_empty = build_result(
        "https://streamfree.vip/embed/v/x",
        "b2",
        "x",
        "pro",
        1,
        br#"{"engine":"mse","playlists":{}}"#,
    )
    .expect_err("mse without playlists");
    assert_eq!(mse_empty.code, ErrorCode::ParseFailed);

    let mse_no_master = build_result(
        "https://streamfree.vip/embed/v/x",
        "b2",
        "x",
        "pro",
        1,
        br##"{"engine":"mse","master":"/missing.m3u8","playlists":{"/other.m3u8":"#EXTM3U"}}"##,
    )
    .expect_err("master missing from playlists");
    assert_eq!(mse_no_master.code, ErrorCode::ParseFailed);

    let bad_json = build_result(
        "https://streamfree.vip/embed/v/x",
        "b2",
        "x",
        "pro",
        1,
        b"not json",
    )
    .expect_err("invalid json");
    assert_eq!(bad_json.code, ErrorCode::ParseFailed);
}

#[test]
fn build_result_normalizes_null_keys_and_missing_replicas() {
    let payload =
        br##"{"engine":"mse","master":"/m.m3u8","playlists":{"/m.m3u8":"#EXTM3U"},"keys":null}"##;
    let result = build_result(
        "https://streamfree.vip/embed/v/x",
        "b2",
        "x",
        "pro",
        1,
        payload,
    )
    .expect("valid mse payload");
    assert_eq!(result.keys, json!({}));
    assert_eq!(result.replicas, json!([]));
    assert!(!result.has_hls, "absent has_hls defaults to false");
    assert_eq!(result.source.as_deref(), Some("b2"));
    assert_eq!(
        result.embed_url.as_deref(),
        Some("https://streamfree.vip/embed/v/x")
    );
}

// ---------------------------------------------------------------------------
// Mock Secure Player server (full offline resolve flow)
// ---------------------------------------------------------------------------

#[derive(Clone)]
enum PlayerReply {
    Iframe {
        kind: &'static str,
        video: &'static str,
    },
    Empty,
    NotFound,
}

struct MockEmbedState {
    video_id: String,
    pass: String,
    source: String,
    server_pub_raw: Vec<u8>,
}

struct MockConfig {
    player: HashMap<String, PlayerReply>,
    embed_status_override: HashMap<String, u16>,
    playback_payload: Value,
    playback_status: u16,
    playback_error_body: String,
    gzip: bool,
}

fn default_player_map() -> HashMap<String, PlayerReply> {
    let mut player = HashMap::new();
    player.insert(
        "pro".to_string(),
        PlayerReply::Iframe {
            kind: "v",
            video: TEST_VIDEO_PRO,
        },
    );
    player.insert(
        "tiktik".to_string(),
        PlayerReply::Iframe {
            kind: "vt",
            video: TEST_VIDEO_PRO,
        },
    );
    player.insert(
        "vip4kv2".to_string(),
        PlayerReply::Iframe {
            kind: "v",
            video: TEST_VIDEO_4K,
        },
    );
    player.insert(
        "vip4k".to_string(),
        PlayerReply::Iframe {
            kind: "vt",
            video: TEST_VIDEO_4K,
        },
    );
    player
}

fn mock_parts_payload() -> Value {
    json!({
        "engine": "parts",
        "codec": "h264",
        "title": "mock.muxed",
        "provider_id": "tiktok-vod",
        "replicas": [],
        "has_hls": false,
        "intro_secs": 5,
        "outro_secs": null,
        "square_pixels": false,
        "parts": [
            ["https://cdn.example/part1.mp4", "upload.1"],
            ["https://cdn.example/part2.mp4", "upload.2"]
        ]
    })
}

fn mock_mse_payload(engine: &str) -> Value {
    let master = "/api/v1/hls/mock/mock/master.m3u8";
    let variant = "/api/v1/hls/mock/mock/source/variant.m3u8";
    let mut playlists = serde_json::Map::new();
    playlists.insert(
        master.to_string(),
        json!("#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=1920x1080\nsource/variant.m3u8\n"),
    );
    playlists.insert(
        variant.to_string(),
        json!("#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:10.0,\nhttps://cdn.example/seg.html\n#EXT-X-ENDLIST\n"),
    );
    json!({
        "engine": engine,
        "codec": "h264",
        "title": "mock.muxed",
        "provider_id": "provmock",
        "replicas": [],
        "has_hls": true,
        "intro_secs": 12,
        "outro_secs": null,
        "master": master,
        "playlists": Value::Object(playlists),
        "keys": {}
    })
}

fn mock_embed_html(server_pub_b64: &str, video: &str, pass: &str, source: &str) -> String {
    let meta = json!({"video": video, "source": source, "pass": pass, "skin": "round"}).to_string();
    let escaped = meta.replace('&', "&amp;").replace('"', "&quot;");
    format!(
        "<!doctype html><html><head><meta name=\"sp-playback-key\" content=\"{server_pub_b64}\" /><meta name=\"sp-embed\" content=\"{escaped}\" /></head><body></body></html>"
    )
}

struct MockServer {
    requests: Mutex<Vec<HttpRequest>>,
    cfg: Mutex<MockConfig>,
    server_key: Mutex<Option<ClientKey>>,
    last_embed: Mutex<Option<MockEmbedState>>,
    last_report: Mutex<Option<Vec<u8>>>,
    last_playback_body: Mutex<Option<Value>>,
}

impl MockServer {
    fn new(cfg: MockConfig) -> Self {
        Self {
            requests: Mutex::new(Vec::new()),
            cfg: Mutex::new(cfg),
            server_key: Mutex::new(None),
            last_embed: Mutex::new(None),
            last_report: Mutex::new(None),
            last_playback_body: Mutex::new(None),
        }
    }

    fn requests(&self) -> Vec<HttpRequest> {
        self.requests.lock().expect("requests lock").clone()
    }

    fn player_qtypes(&self) -> Vec<String> {
        self.requests()
            .into_iter()
            .filter(|req| req.url.starts_with(PLAYER_PHP_URL))
            .filter_map(|req| {
                url::Url::parse(&req.url)
                    .ok()?
                    .query_pairs()
                    .find(|(key, _)| key == "type")
                    .map(|(_, value)| value.into_owned())
            })
            .collect()
    }

    fn handle(&self, req: HttpRequest) -> Result<HttpResponse, TransportError> {
        self.requests
            .lock()
            .expect("requests lock")
            .push(req.clone());

        if req.url.starts_with(PLAYER_PHP_URL) {
            let parsed = url::Url::parse(&req.url).map_err(|error| {
                TransportError::new(TransportErrorKind::Other, error.to_string())
            })?;
            let params: HashMap<String, String> = parsed.query_pairs().into_owned().collect();
            let qtype = params.get("type").cloned().unwrap_or_default();
            let reply = self
                .cfg
                .lock()
                .expect("cfg lock")
                .player
                .get(&qtype)
                .cloned()
                .unwrap_or(PlayerReply::Empty);
            let body = match reply {
                PlayerReply::Iframe { kind, video } => format!(
                    r#"<iframe class="metaframe rptss" src="https://streamfree.vip/embed/{kind}/{video}" referrerPolicy="unsafe-url"></iframe>"#
                ),
                PlayerReply::Empty => String::new(),
                PlayerReply::NotFound => format!(
                    r#"<iframe src="https://hhpanda.st/wp-content/themes/hhpanda/not-found.jpg"></iframe>"#
                ),
            };
            return Ok(HttpResponse {
                status: 200,
                body: body.into_bytes(),
                headers: Vec::new(),
            });
        }

        if req.url.starts_with("https://streamfree.vip/embed/") && req.url != PLAYBACK_API_URL {
            let path = req.url.trim_start_matches("https://streamfree.vip/embed/");
            let (kind, video) = path.split_once('/').unwrap_or(("", ""));
            let override_status = self
                .cfg
                .lock()
                .expect("cfg lock")
                .embed_status_override
                .get(video)
                .copied();
            if let Some(status) = override_status {
                return Ok(HttpResponse {
                    status,
                    body: b"not found".to_vec(),
                    headers: Vec::new(),
                });
            }
            let source = if kind == "vt" { "tiktok" } else { "b2" };
            let key = ClientKey::generate().map_err(|error| {
                TransportError::new(TransportErrorKind::Other, error.to_string())
            })?;
            let pub_b64 = b64url_encode(key.public_raw());
            let pub_raw = key.public_raw().to_vec();
            let pass = format!("1798698264.mockpass-{video}");
            *self.server_key.lock().expect("server key lock") = Some(key);
            *self.last_embed.lock().expect("embed lock") = Some(MockEmbedState {
                video_id: video.to_string(),
                pass: pass.clone(),
                source: source.to_string(),
                server_pub_raw: pub_raw,
            });
            return Ok(HttpResponse {
                status: 200,
                body: mock_embed_html(&pub_b64, video, &pass, source).into_bytes(),
                headers: Vec::new(),
            });
        }

        if req.url == PLAYBACK_API_URL {
            let body: Value = serde_json::from_slice(req.body.as_deref().unwrap_or_default())
                .map_err(|error| {
                    TransportError::new(TransportErrorKind::Other, error.to_string())
                })?;
            *self.last_playback_body.lock().expect("body lock") = Some(body.clone());
            let cfg = self.cfg.lock().expect("cfg lock");
            if cfg.playback_status != 200 {
                return Ok(HttpResponse {
                    status: cfg.playback_status,
                    body: cfg.playback_error_body.clone().into_bytes(),
                    headers: Vec::new(),
                });
            }
            let payload = cfg.playback_payload.clone();
            let gzip = cfg.gzip;
            drop(cfg);

            let video_id = body["video_id"].as_str().unwrap_or_default().to_string();
            let client_pub_raw = b64url_decode(body["public_key"].as_str().unwrap_or_default())
                .map_err(|error| {
                    TransportError::new(TransportErrorKind::Other, error.to_string())
                })?;
            let sealed_report = b64url_decode(body["report"].as_str().unwrap_or_default())
                .map_err(|error| {
                    TransportError::new(TransportErrorKind::Other, error.to_string())
                })?;
            let server_key = self
                .server_key
                .lock()
                .expect("server key lock")
                .take()
                .ok_or_else(|| TransportError::new(TransportErrorKind::Other, "no server key"))?;
            let (expected_video, expected_pass, expected_source, server_pub_raw) = {
                let embed_guard = self.last_embed.lock().expect("embed lock");
                let state = embed_guard.as_ref().ok_or_else(|| {
                    TransportError::new(TransportErrorKind::Other, "no embed state")
                })?;
                (
                    state.video_id.clone(),
                    state.pass.clone(),
                    state.source.clone(),
                    state.server_pub_raw.clone(),
                )
            };
            assert_eq!(video_id, expected_video);
            assert_eq!(body["pass"].as_str(), Some(expected_pass.as_str()));
            assert_eq!(body["source"].as_str(), Some(expected_source.as_str()));
            let shared = server_key.derive_shared(&client_pub_raw).map_err(|error| {
                TransportError::new(TransportErrorKind::Other, error.to_string())
            })?;
            let keys = derive_session_keys(&shared, &client_pub_raw, &server_pub_raw).map_err(
                |error| TransportError::new(TransportErrorKind::Other, error.to_string()),
            )?;
            let report_plain = open_with_key(&keys.report, &sealed_report, video_id.as_bytes())
                .map_err(|error| {
                    TransportError::new(TransportErrorKind::Other, error.to_string())
                })?;
            *self.last_report.lock().expect("report lock") = Some(report_plain);
            let payload_json = serde_json::to_vec(&payload).map_err(|error| {
                TransportError::new(TransportErrorKind::Other, error.to_string())
            })?;
            let plaintext = if gzip {
                gzip_bytes(&payload_json)
            } else {
                payload_json
            };
            let iv = [7u8; 12];
            let sealed = seal_with_key(&keys.answer, &iv, &plaintext, video_id.as_bytes())
                .map_err(|error| {
                    TransportError::new(TransportErrorKind::Other, error.to_string())
                })?;
            return Ok(HttpResponse {
                status: 200,
                body: sealed,
                headers: Vec::new(),
            });
        }

        Err(TransportError::new(
            TransportErrorKind::Other,
            format!("mock: unexpected request {}", req.url),
        ))
    }
}

impl HhpandaTransport for MockServer {
    fn send(
        &self,
        req: HttpRequest,
    ) -> Pin<Box<dyn Future<Output = Result<HttpResponse, TransportError>> + Send + '_>> {
        let outcome = self.handle(req);
        Box::pin(async move { outcome })
    }
}

fn default_mock_config() -> MockConfig {
    MockConfig {
        player: default_player_map(),
        embed_status_override: HashMap::new(),
        playback_payload: mock_parts_payload(),
        playback_status: 200,
        playback_error_body: String::new(),
        gzip: true,
    }
}

// ---------------------------------------------------------------------------
// Resolve flow tests
// ---------------------------------------------------------------------------

#[tokio::test]
async fn mock_resolve_1080_falls_back_from_pro_to_tiktik_parts() {
    let mut cfg = default_mock_config();
    cfg.player.insert("pro".to_string(), PlayerReply::Empty);
    let server = MockServer::new(cfg);

    let result = resolve_stream_with(&server, TEST_NO_DELAY, "59", "tap-173", 1, "1080")
        .await
        .expect("tiktik fallback resolves");
    assert_eq!(result.qtype, "tiktik");
    assert_eq!(result.engine, "parts");
    assert_eq!(result.sv, 1);
    assert_eq!(result.video_id, TEST_VIDEO_PRO);
    assert_eq!(result.source.as_deref(), Some("tiktok"));
    assert_eq!(
        result.embed_url.as_deref(),
        Some("https://streamfree.vip/embed/vt/sPAHIrPz")
    );
    assert_eq!(result.title.as_deref(), Some("mock.muxed"));
    assert_eq!(result.square_pixels, Some(false));
    assert!(!result.has_hls);
    assert_eq!(result.parts.len(), 2);
    assert_eq!(result.parts[0].url, "https://cdn.example/part1.mp4");
    assert_eq!(result.parts[0].upload_id, "upload.1");
    assert_eq!(result.parts[1].upload_id, "upload.2");
    assert!(result.playlists.is_empty());
    assert_eq!(result.keys, json!({}));

    assert_eq!(server.player_qtypes(), vec!["pro", "tiktik"]);
    let requests = server.requests();
    assert_eq!(requests.len(), 4, "2 player + 1 embed + 1 playback");
    let player_pro = &requests[0];
    assert_eq!(player_pro.method, "GET");
    let player_url = url::Url::parse(&player_pro.url).unwrap();
    let params: HashMap<String, String> = player_url.query_pairs().into_owned().collect();
    assert_eq!(
        params.get("action").map(String::as_str),
        Some("dox_ajax_player")
    );
    assert_eq!(params.get("post_id").map(String::as_str), Some("59"));
    assert_eq!(
        params.get("chapter_st").map(String::as_str),
        Some("tap-173")
    );
    assert_eq!(params.get("type").map(String::as_str), Some("pro"));
    assert_eq!(params.get("sv").map(String::as_str), Some("1"));
    assert_eq!(
        player_pro.header_value("X-Requested-With"),
        Some("XMLHttpRequest")
    );
    assert_eq!(player_pro.header_value("Referer"), Some(REFERER_BASE));

    let embed_req = &requests[2];
    assert_eq!(embed_req.method, "GET");
    assert_eq!(embed_req.url, "https://streamfree.vip/embed/vt/sPAHIrPz");
    assert_eq!(embed_req.header_value("Referer"), Some(REFERER_BASE));

    let playback_req = &requests[3];
    assert_eq!(playback_req.method, "POST");
    assert_eq!(playback_req.url, PLAYBACK_API_URL);
    assert_eq!(
        playback_req.header_value("Content-Type"),
        Some("application/json")
    );
    assert_eq!(playback_req.header_value("x-sp-csrf"), Some("1"));
    assert_eq!(
        playback_req.header_value("Origin"),
        Some("https://streamfree.vip")
    );
    assert_eq!(
        playback_req.header_value("Referer"),
        Some("https://streamfree.vip/embed/vt/sPAHIrPz")
    );

    let body = server
        .last_playback_body
        .lock()
        .unwrap()
        .clone()
        .expect("playback body");
    assert_eq!(body["video_id"], TEST_VIDEO_PRO);
    assert_eq!(body["source"], "tiktok");
    let client_pub = b64url_decode(body["public_key"].as_str().unwrap()).unwrap();
    assert_eq!(client_pub.len(), 65);
    assert_eq!(client_pub[0], 0x04);
    let sealed_report = b64url_decode(body["report"].as_str().unwrap()).unwrap();
    assert_eq!(sealed_report.len(), 12 + PLAYBACK_REPORT.len() + 16);
    let report = server
        .last_report
        .lock()
        .unwrap()
        .clone()
        .expect("decrypted report");
    assert_eq!(report, PLAYBACK_REPORT);
}

#[tokio::test]
async fn mock_resolve_1080_pro_mse_succeeds_on_first_qtype() {
    let mut cfg = default_mock_config();
    cfg.playback_payload = mock_mse_payload("mse");
    let server = MockServer::new(cfg);

    let result = resolve_stream_with(&server, TEST_NO_DELAY, "59", "tap-173", 2, "1080")
        .await
        .expect("pro resolves");
    assert_eq!(result.qtype, "pro");
    assert_eq!(result.engine, "mse");
    assert_eq!(result.sv, 2);
    assert_eq!(result.video_id, TEST_VIDEO_PRO);
    assert_eq!(result.source.as_deref(), Some("b2"));
    assert_eq!(result.title.as_deref(), Some("mock.muxed"));
    assert_eq!(result.provider_id.as_deref(), Some("provmock"));
    assert!(result.has_hls);
    assert_eq!(result.intro_secs, Some(json!(12)));
    assert_eq!(result.outro_secs, None);
    assert_eq!(result.square_pixels, None);
    assert_eq!(result.playlists.len(), 2);
    let master = result.master.as_deref().expect("master");
    assert!(result.playlists.contains_key(master));
    assert!(result
        .playlists
        .values()
        .any(|text| text.contains("https://cdn.example/seg.html")));
    assert_eq!(result.keys, json!({}));
    assert!(result.parts.is_empty());

    assert_eq!(server.player_qtypes(), vec!["pro"]);
}

#[tokio::test]
async fn mock_resolve_native_engine_payload() {
    let mut cfg = default_mock_config();
    cfg.playback_payload = mock_mse_payload("native");
    let server = MockServer::new(cfg);
    let result = resolve_stream_with(&server, TEST_NO_DELAY, "59", "tap-173", 1, "1080")
        .await
        .expect("native resolves");
    assert_eq!(result.engine, "native");
    assert_eq!(result.playlists.len(), 2);
    assert!(result.has_hls);
}

#[tokio::test]
async fn mock_resolve_auto_walks_qtype_order_and_falls_back() {
    let mut cfg = default_mock_config();
    cfg.player.insert("pro".to_string(), PlayerReply::NotFound);
    cfg.embed_status_override
        .insert(TEST_VIDEO_4K.to_string(), 404);
    let server = MockServer::new(cfg);

    let result = resolve_stream_with(&server, TEST_NO_DELAY, "59", "tap-173", 1, "auto")
        .await
        .expect("tiktik resolves last");
    assert_eq!(result.qtype, "tiktik");
    assert_eq!(result.engine, "parts");
    assert_eq!(server.player_qtypes(), vec!["pro", "vip4kv2", "tiktik"]);
    let embed_urls: Vec<String> = server
        .requests()
        .into_iter()
        .filter(|req| {
            req.url.starts_with("https://streamfree.vip/embed/") && req.url != PLAYBACK_API_URL
        })
        .map(|req| req.url)
        .collect();
    assert_eq!(
        embed_urls,
        vec![
            "https://streamfree.vip/embed/v/LBC1tPvK".to_string(),
            "https://streamfree.vip/embed/vt/sPAHIrPz".to_string(),
        ]
    );
}

#[tokio::test]
async fn mock_resolve_4k_success_and_unavailable() {
    let mut ok_cfg = default_mock_config();
    ok_cfg.playback_payload = mock_mse_payload("mse");
    let ok_server = MockServer::new(ok_cfg);
    let ok = resolve_stream_with(&ok_server, TEST_NO_DELAY, "59", "tap-173", 1, "4k")
        .await
        .expect("vip4kv2 resolves");
    assert_eq!(ok.qtype, "vip4kv2");
    assert_eq!(ok.video_id, TEST_VIDEO_4K);
    assert_eq!(ok.engine, "mse");
    assert_eq!(ok_server.player_qtypes(), vec!["vip4kv2"]);

    let mut fail_cfg = default_mock_config();
    fail_cfg
        .player
        .insert("vip4kv2".to_string(), PlayerReply::Empty);
    fail_cfg
        .player
        .insert("vip4k".to_string(), PlayerReply::NotFound);
    let fail_server = MockServer::new(fail_cfg);
    let error = resolve_stream_with(&fail_server, TEST_NO_DELAY, "59", "tap-173", 1, "4k")
        .await
        .expect_err("no 4k qtype available");
    assert_eq!(error.code, ErrorCode::QualityUnavailable);
    assert!(error.to_string().contains("quality_unavailable"));
    assert!(error.to_string().contains("vip4kv2"));
    assert!(error.to_string().contains("vip4k"));
    assert_eq!(fail_server.player_qtypes(), vec!["vip4kv2", "vip4k"]);
}

#[tokio::test]
async fn mock_resolve_all_qtypes_fail_returns_quality_unavailable() {
    let mut cfg = default_mock_config();
    cfg.player.insert("pro".to_string(), PlayerReply::Empty);
    cfg.player
        .insert("tiktik".to_string(), PlayerReply::NotFound);
    let server = MockServer::new(cfg);
    let error = resolve_stream_with(&server, TEST_NO_DELAY, "59", "tap-173", 1, "1080")
        .await
        .expect_err("all failed");
    assert_eq!(error.code, ErrorCode::QualityUnavailable);
    assert_eq!(server.player_qtypes(), vec!["pro", "tiktik"]);
    assert!(error.to_string().contains("pro"), "error={error}");
    assert!(error.to_string().contains("tiktik"), "error={error}");
}

#[tokio::test]
async fn mock_playback_409_reports_code_without_secrets() {
    let mut cfg = default_mock_config();
    cfg.player.insert("tiktik".to_string(), PlayerReply::Empty);
    cfg.playback_status = 409;
    cfg.playback_error_body =
        r#"{"type":"about:blank","title":"Playback unavailable","status":409,"code":"playback_key_changed","detail":"Khoá phiên phát đã thay đổi"}"#
            .to_string();
    let server = MockServer::new(cfg);
    let error = resolve_stream_with(&server, TEST_NO_DELAY, "59", "tap-173", 1, "1080")
        .await
        .expect_err("409 fails qtype");
    assert_eq!(error.code, ErrorCode::QualityUnavailable);
    let text = error.to_string();
    assert!(text.contains("playback_failed"), "text={text}");
    assert!(text.contains("409"), "text={text}");
    assert!(text.contains("playback_key_changed"), "text={text}");
    let pass = server
        .last_embed
        .lock()
        .unwrap()
        .as_ref()
        .map(|state| state.pass.clone())
        .expect("embed pass captured");
    assert!(!pass.is_empty());
    assert!(
        !text.contains(&pass),
        "error must never contain the embed pass"
    );
    assert_eq!(server.player_qtypes(), vec!["pro", "tiktik"]);
}

#[tokio::test]
async fn mock_invalid_payload_fails_qtype_and_surfaces_parse_failed() {
    let mut cfg = default_mock_config();
    cfg.playback_payload = json!({"engine": "dash"});
    let server = MockServer::new(cfg);
    let error = resolve_stream_with(&server, TEST_NO_DELAY, "59", "tap-173", 1, "1080")
        .await
        .expect_err("bad payload fails");
    assert_eq!(error.code, ErrorCode::QualityUnavailable);
    assert!(error.to_string().contains("parse_failed"), "text={error}");
    assert_eq!(server.player_qtypes(), vec!["pro", "tiktik"]);
}

#[tokio::test]
async fn resolve_invalid_inputs_fail_without_network() {
    let server = MockServer::new(default_mock_config());
    let cases: [(&str, &str, u8, &str); 8] = [
        ("", "tap-1", 1, "1080"),
        ("abc", "tap-1", 1, "1080"),
        ("59", "", 1, "1080"),
        ("59", "tap 1", 1, "1080"),
        ("59", "tap-1", 0, "1080"),
        ("59", "tap-1", 3, "1080"),
        ("59", "tap-1", 1, "720"),
        ("59", "tap-1", 1, ""),
    ];
    for (post_id, ep, sv, quality) in cases {
        let result = resolve_stream_with(&server, TEST_NO_DELAY, post_id, ep, sv, quality).await;
        assert_eq!(
            result.expect_err("invalid input").code,
            ErrorCode::InvalidInput,
            "case ({post_id:?},{ep:?},{sv},{quality:?})"
        );
    }
    assert!(
        server.requests().is_empty(),
        "validation must not hit the network"
    );
}

#[tokio::test]
async fn resolve_invalid_inputs_return_invalid_input_code() {
    let server = MockServer::new(default_mock_config());
    let error = resolve_stream_with(&server, TEST_NO_DELAY, "59", "tap-1", 3, "1080")
        .await
        .expect_err("bad sv");
    assert_eq!(error.code, ErrorCode::InvalidInput);
    let error = resolve_stream_with(&server, TEST_NO_DELAY, "59", "tap-1", 1, "720")
        .await
        .expect_err("bad quality");
    assert_eq!(error.code, ErrorCode::InvalidInput);
    let error = resolve_stream_with(&server, TEST_NO_DELAY, "abc", "tap-1", 1, "1080")
        .await
        .expect_err("bad post_id");
    assert_eq!(error.code, ErrorCode::InvalidInput);
    let error = resolve_stream_with(&server, TEST_NO_DELAY, "59", "tap 1", 1, "1080")
        .await
        .expect_err("bad ep");
    assert_eq!(error.code, ErrorCode::InvalidInput);
    assert!(server.requests().is_empty());
}

// ---------------------------------------------------------------------------
// Search / fetch flow tests
// ---------------------------------------------------------------------------

#[tokio::test]
async fn search_empty_query_returns_empty_without_network() {
    let transport = ScriptedTransport::new(Vec::new());
    let items = search_shows_with(&transport, TEST_NO_DELAY, "  \t\n")
        .await
        .expect("empty query is ok");
    assert!(items.is_empty());
    assert!(transport.requests().is_empty());

    let command_items = video_source_1_search_shows("   ".to_string())
        .await
        .expect("command empty query");
    assert!(command_items.is_empty());
}

#[tokio::test]
async fn search_live_success_uses_ajax_only() {
    let transport = ScriptedTransport::new(vec![http_ok(SEARCH_HTML.as_bytes().to_vec())]);
    let items = search_shows_with(&transport, TEST_NO_DELAY, "  tien nghich  ")
        .await
        .expect("live search ok");
    assert_eq!(items.len(), 3);
    assert_eq!(items[0].slug, "tien-nghich");
    let requests = transport.requests();
    assert_eq!(requests.len(), 1);
    let req = &requests[0];
    assert_eq!(req.method, "POST");
    assert_eq!(req.url, ADMIN_AJAX_URL);
    assert_eq!(req.header_value("X-Requested-With"), Some("XMLHttpRequest"));
    assert!(req
        .header_value("Content-Type")
        .unwrap_or_default()
        .starts_with("application/x-www-form-urlencoded"));
    let body = String::from_utf8(req.body.clone().expect("form body")).unwrap();
    assert!(body.contains("action=dox_ajax_live_search"), "body={body}");
    assert!(body.contains("search=tien+nghich"), "body={body}");
}

#[tokio::test]
async fn search_live_failure_falls_back_to_wp_rest() {
    let transport = ScriptedTransport::new(vec![
        http_status(500, "server error"),
        http_ok(WP_REST_JSON.as_bytes().to_vec()),
    ]);
    let items = search_shows_with(&transport, TEST_NO_DELAY, "tien nghich")
        .await
        .expect("wp rest fallback ok");
    assert_eq!(items.len(), 16);
    assert_eq!(items[0].slug, "tien-nghich-movie-thi-tien-chi-chien");
    assert_eq!(items[0].post_id, Some(17625));
    let requests = transport.requests();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0].method, "POST");
    assert_eq!(requests[1].method, "GET");
    assert!(requests[1].url.starts_with(WP_REST_POSTS_URL));
    let parsed = url::Url::parse(&requests[1].url).unwrap();
    let pairs: HashMap<String, String> = parsed.query_pairs().into_owned().collect();
    assert_eq!(pairs.get("search").map(String::as_str), Some("tien nghich"));
    assert_eq!(pairs.get("per_page").map(String::as_str), Some("30"));
    assert_eq!(
        pairs.get("_fields").map(String::as_str),
        Some("id,link,title,modified,yoast_head_json.og_image")
    );
}

#[tokio::test]
async fn search_live_empty_falls_back_to_wp_rest() {
    let transport = ScriptedTransport::new(vec![
        http_ok(Vec::new()),
        http_ok(WP_REST_JSON.as_bytes().to_vec()),
    ]);
    let items = search_shows_with(&transport, TEST_NO_DELAY, "tien nghich")
        .await
        .expect("fallback after empty live search");
    assert_eq!(items.len(), 16);
    assert_eq!(transport.requests().len(), 2);
}

#[tokio::test]
async fn search_both_fail_returns_search_failed() {
    let transport = ScriptedTransport::new(vec![
        http_status(500, "live down"),
        http_status(503, "rest down"),
        http_status(503, "rest down"),
        http_status(503, "rest down"),
    ]);
    let error = search_shows_with(&transport, TEST_NO_DELAY, "tien nghich")
        .await
        .expect_err("both endpoints failed");
    assert_eq!(error.code, ErrorCode::SearchFailed);
    assert!(error.to_string().contains("503"), "error={error}");
    assert_eq!(
        transport.requests().len(),
        4,
        "POST once + GET retried twice"
    );
}

#[tokio::test]
async fn fetch_show_mock_returns_detail_and_normalizes_url() {
    for input in [
        "  https://hhpanda.st/tien-nghich/  ",
        "tien-nghich",
        "https://www.hhpanda.st/tien-nghich",
    ] {
        let transport = ScriptedTransport::new(vec![http_ok(SHOW_HTML.as_bytes().to_vec())]);
        let detail = fetch_show_with(&transport, TEST_NO_DELAY, input)
            .await
            .expect("show fetched");
        assert_eq!(detail.slug, "tien-nghich");
        assert_eq!(detail.title, "Tiên Nghịch");
        assert_eq!(detail.url, "https://hhpanda.st/tien-nghich");
        assert_eq!(detail.post_id.as_deref(), Some("59"));
        assert_eq!(detail.episodes.len(), 6);
        let requests = transport.requests();
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0].method, "GET");
        assert_eq!(requests[0].url, "https://hhpanda.st/tien-nghich");
    }
}

#[tokio::test]
async fn fetch_show_retries_5xx_then_succeeds() {
    let transport = ScriptedTransport::new(vec![
        http_status(502, "bad gateway"),
        http_ok(SHOW_HTML.as_bytes().to_vec()),
    ]);
    let detail = fetch_show_with(&transport, TEST_NO_DELAY, "tien-nghich")
        .await
        .expect("retry succeeds");
    assert_eq!(detail.episodes.len(), 6);
    assert_eq!(transport.requests().len(), 2);
}

#[tokio::test]
async fn fetch_show_http_404_fails_with_context_and_no_retry() {
    let transport = ScriptedTransport::new(vec![http_status(404, "not found")]);
    let error = fetch_show_with(&transport, TEST_NO_DELAY, "khong-ton-tai")
        .await
        .expect_err("404 fails");
    assert_eq!(error.code, ErrorCode::ShowFetchFailed);
    assert!(error.to_string().contains("404"), "error={error}");
    assert!(
        !error.to_string().contains("khong-ton-tai"),
        "slug must not leak in error: {error}"
    );
    assert_eq!(transport.requests().len(), 1);
}

#[tokio::test]
async fn fetch_show_page_without_episodes_returns_ok_empty() {
    let html =
        "<html><head><title>Pháp Tướng</title></head><body><h1>Pháp Tướng</h1></body></html>";
    let transport = ScriptedTransport::new(vec![http_ok(html.as_bytes().to_vec())]);
    let detail = fetch_show_with(&transport, TEST_NO_DELAY, "phap-tuong")
        .await
        .expect("empty episode page is still a valid show");
    assert_eq!(detail.slug, "phap-tuong");
    assert_eq!(detail.title, "Pháp Tướng");
    assert!(detail.episodes.is_empty());
    assert_eq!(detail.post_id, None);
}

#[tokio::test]
async fn fetch_show_returns_thumbnail_from_show_page() {
    let html = r#"<html><head>
        <meta property="og:image" content="https://hhpanda.st/wp-content/uploads/2026/08/Tien-Nghich-Movie.jpg" />
        </head><body><h1>Tiên Nghịch</h1></body></html>"#;
    let transport = ScriptedTransport::new(vec![http_ok(html.as_bytes().to_vec())]);
    let detail = fetch_show_with(&transport, TEST_NO_DELAY, "tien-nghich")
        .await
        .expect("show fetched");
    assert_eq!(
        detail.thumbnail.as_deref(),
        Some("https://hhpanda.st/wp-content/uploads/2026/08/Tien-Nghich-Movie.jpg")
    );
}

#[tokio::test]
async fn fetch_show_rejects_invalid_input_without_network() {
    let bad_inputs = [
        "",
        "   ",
        "https://evil.com/tien-nghich",
        "https://hhpanda.st/watch-tien-nghich/tap-173-sv1.html",
        "tien-nghich/tap-173-sv1.html",
        "..",
        "https://hhpanda.st/",
        "tien nghich",
        "https://hhpanda.st:8443/tien-nghich",
        "https://user@hhpanda.st/tien-nghich",
        "https://hhpanda.st/tien-nghich?x=1",
    ];
    for input in bad_inputs {
        let transport = ScriptedTransport::new(Vec::new());
        let error = fetch_show_with(&transport, TEST_NO_DELAY, input)
            .await
            .expect_err("invalid input must fail");
        assert_eq!(error.code, ErrorCode::InvalidInput, "input={input:?}");
        assert!(transport.requests().is_empty(), "input={input:?}");
    }
}

// ---------------------------------------------------------------------------
// Retry policy tests
// ---------------------------------------------------------------------------

#[tokio::test]
async fn send_with_retry_retries_transient_get_status_and_errors() {
    let transport = ScriptedTransport::new(vec![
        http_status(503, "busy"),
        Err(TransportError::new(TransportErrorKind::Timeout, "slow")),
        http_ok("ok"),
    ]);
    let response = send_with_retry(
        &transport,
        &HttpRequest::get("https://hhpanda.st/x"),
        TEST_NO_DELAY,
    )
    .await
    .expect("retry succeeds");
    assert_eq!(response.status, 200);
    assert_eq!(transport.requests().len(), 3);

    let transport = ScriptedTransport::new(vec![
        Err(TransportError::new(TransportErrorKind::Connect, "refused")),
        http_status(429, "rate limited"),
        http_ok("ok"),
    ]);
    let response = send_with_retry(
        &transport,
        &HttpRequest::get("https://hhpanda.st/x"),
        TEST_NO_DELAY,
    )
    .await
    .expect("retry succeeds after connect + 429");
    assert_eq!(response.status, 200);
    assert_eq!(transport.requests().len(), 3);
}

#[tokio::test]
async fn send_with_retry_gives_up_after_max_retries() {
    let transport = ScriptedTransport::new(vec![
        http_status(503, "busy"),
        http_status(503, "busy"),
        http_status(503, "busy"),
    ]);
    let response = send_with_retry(
        &transport,
        &HttpRequest::get("https://hhpanda.st/x"),
        TEST_NO_DELAY,
    )
    .await
    .expect("status response returned");
    assert_eq!(response.status, 503);
    assert_eq!(transport.requests().len(), 3, "initial + 2 retries");
}

#[tokio::test]
async fn send_with_retry_does_not_retry_4xx_or_post() {
    let transport = ScriptedTransport::new(vec![http_status(404, "missing")]);
    let response = send_with_retry(
        &transport,
        &HttpRequest::get("https://hhpanda.st/x"),
        TEST_NO_DELAY,
    )
    .await
    .expect("404 returned");
    assert_eq!(response.status, 404);
    assert_eq!(transport.requests().len(), 1);

    let transport = ScriptedTransport::new(vec![http_status(503, "busy"), http_ok("late")]);
    let response = send_with_retry(
        &transport,
        &HttpRequest::post("https://hhpanda.st/x"),
        TEST_NO_DELAY,
    )
    .await
    .expect("POST 503 returned");
    assert_eq!(response.status, 503);
    assert_eq!(transport.requests().len(), 1, "POST is never retried");

    let transport = ScriptedTransport::new(vec![Err(TransportError::new(
        TransportErrorKind::Other,
        "bad url",
    ))]);
    let error = send_with_retry(
        &transport,
        &HttpRequest::get("https://hhpanda.st/x"),
        TEST_NO_DELAY,
    )
    .await
    .expect_err("non-retryable error returned");
    assert_eq!(error.kind, TransportErrorKind::Other);
    assert_eq!(transport.requests().len(), 1);
}

// ---------------------------------------------------------------------------
// Command + serde shape tests
// ---------------------------------------------------------------------------

#[tokio::test]
async fn commands_reject_invalid_input_with_code_strings() {
    let error = super::resolve::resolve_stream("59", "tap-1", 3, "1080")
        .await
        .expect_err("bad sv");
    assert_eq!(error.code, ErrorCode::InvalidInput, "error={error}");
    let error = super::resolve::resolve_stream("59", "tap-1", 1, "720")
        .await
        .expect_err("bad quality");
    assert_eq!(error.code, ErrorCode::InvalidInput, "error={error}");
}

#[test]
fn dto_serializes_camel_case_fields() {
    let mse_bytes = serde_json::to_vec(&mock_mse_payload("mse")).unwrap();
    let result = build_result(
        "https://streamfree.vip/embed/v/x",
        "b2",
        "x",
        "pro",
        1,
        &mse_bytes,
    )
    .expect("mse result");
    let value = serde_json::to_value(&result).unwrap();
    for key in [
        "engine",
        "qtype",
        "sv",
        "videoId",
        "source",
        "embedUrl",
        "codec",
        "title",
        "providerId",
        "replicas",
        "hasHls",
        "introSecs",
        "master",
        "playlists",
        "keys",
        "parts",
    ] {
        assert!(value.get(key).is_some(), "missing {key} in {value}");
    }
    assert!(value.get("video_id").is_none());
    assert!(value.get("intro_secs").is_none());
    assert!(
        value.get("outroSecs").is_none(),
        "null outroSecs is omitted"
    );
    assert!(value.get("squarePixels").is_none(), "absurd on mse payload");

    let parts_bytes = serde_json::to_vec(&mock_parts_payload()).unwrap();
    let parts_result = build_result(
        "https://streamfree.vip/embed/vt/x",
        "tiktok",
        "x",
        "tiktik",
        1,
        &parts_bytes,
    )
    .expect("parts result");
    let parts_value = serde_json::to_value(&parts_result).unwrap();
    assert_eq!(
        parts_value["parts"][0]["url"],
        "https://cdn.example/part1.mp4"
    );
    assert_eq!(parts_value["parts"][0]["uploadId"], "upload.1");
    assert_eq!(parts_value["squarePixels"], false);
    assert_eq!(parts_value["videoId"], "x");

    let episode = HhpandaEpisode {
        post_id: "59".to_string(),
        ep: "tap-173".to_string(),
        sv: 1,
        href: "https://hhpanda.st/watch-x/tap-173-sv1.html".to_string(),
        label: Some("Tập 173".to_string()),
    };
    let episode_value = serde_json::to_value(&episode).unwrap();
    assert_eq!(episode_value["postId"], "59");
    let summary = HhpandaShowSummary {
        slug: "tien-nghich".to_string(),
        title: "Tiên Nghịch".to_string(),
        url: "https://hhpanda.st/tien-nghich".to_string(),
        post_id: Some(1),
        thumbnail: None,
        en_name: Some("Xian Ni".to_string()),
        modified: Some("2026-10-04T17:09:34".to_string()),
    };
    let summary_value = serde_json::to_value(&summary).unwrap();
    assert_eq!(summary_value["postId"], 1);
    assert_eq!(summary_value["enName"], "Xian Ni");
    assert!(summary_value.get("thumbnail").is_none());
}

// ---------------------------------------------------------------------------
// WP REST show list tests (video_source_1_list_shows)
// ---------------------------------------------------------------------------

const WP_LIST_PAGE_2_JSON: &str = r#"[
  {
    "id": 9999,
    "modified": "2026-12-27T10:00:00",
    "date": "2026-12-27T09:00:00",
    "link": "https:\/\/hhpanda.st\/phim-moi",
    "title": { "rendered": "Phim M\u1edbi" }
  },
  {
    "id": 17625,
    "modified": "2026-10-04T17:09:34",
    "date": "2026-09-01T08:00:00",
    "link": "https:\/\/hhpanda.st\/tien-nghich-movie-thi-tien-chi-chien",
    "title": { "rendered": "Duplicate" }
  },
  {
    "id": 8888,
    "modified": "2026-12-26T11:00:00",
    "date": "2026-12-25T09:00:00",
    "link": "https:\/\/evil.example\/not-hhpanda",
    "title": { "rendered": "Foreign" }
  }
]"#;

fn header(name: &str, value: &str) -> (String, String) {
    (name.to_string(), value.to_string())
}

#[test]
fn wp_rest_parse_fills_modified_and_keeps_search_compatible() {
    let items = parse_wp_rest_posts(WP_REST_JSON).expect("valid wp rest payload");
    assert_eq!(items.len(), 16);
    assert_eq!(items[0].slug, "tien-nghich-movie-thi-tien-chi-chien");
    assert_eq!(items[0].modified.as_deref(), Some("2026-10-04T17:09:34"));
    assert_eq!(items[1].modified.as_deref(), Some("2026-12-03T11:06:06"));
}

#[tokio::test]
async fn list_shows_paginates_by_total_pages_and_dedupes_slugs() {
    let transport = ScriptedTransport::new(vec![
        http_ok_with_headers(
            WP_REST_JSON.as_bytes().to_vec(),
            vec![header("X-WP-TotalPages", "2")],
        ),
        http_ok_with_headers(
            WP_LIST_PAGE_2_JSON.as_bytes().to_vec(),
            vec![header("x-wp-totalpages", "2")],
        ),
    ]);
    let items = list_shows_with(&transport, TEST_NO_DELAY)
        .await
        .expect("list shows paginates");
    assert_eq!(
        items.len(),
        17,
        "16 fixture + 1 new, duplicate/foreign skipped"
    );
    assert_eq!(items[0].slug, "tien-nghich-movie-thi-tien-chi-chien");
    assert_eq!(
        items.last().map(|item| item.slug.as_str()),
        Some("phim-moi")
    );
    assert_eq!(
        items.last().and_then(|item| item.modified.as_deref()),
        Some("2026-12-27T10:00:00")
    );
    let requests = transport.requests();
    assert_eq!(requests.len(), 2);
    for (index, req) in requests.iter().enumerate() {
        assert_eq!(req.method, "GET");
        assert!(req.url.starts_with(WP_REST_POSTS_URL));
        let parsed = url::Url::parse(&req.url).unwrap();
        let pairs: HashMap<String, String> = parsed.query_pairs().into_owned().collect();
        assert_eq!(pairs.get("per_page").map(String::as_str), Some("100"));
        assert_eq!(
            pairs.get("page").map(String::as_str),
            Some((index + 1).to_string().as_str())
        );
        assert_eq!(
            pairs.get("_fields").map(String::as_str),
            Some("id,modified,date,link,title,yoast_head_json.og_image")
        );
        assert_eq!(req.header_value("Accept"), Some("application/json"));
    }
}

#[tokio::test]
async fn list_shows_defaults_to_single_page_without_header() {
    let transport = ScriptedTransport::new(vec![http_ok(WP_REST_JSON.as_bytes().to_vec())]);
    let items = list_shows_with(&transport, TEST_NO_DELAY)
        .await
        .expect("single page list");
    assert_eq!(items.len(), 16);
    assert_eq!(transport.requests().len(), 1);
}

#[tokio::test]
async fn list_shows_respects_safe_page_cap() {
    let transport = ScriptedTransport::new(vec![
        http_ok_with_headers(
            WP_REST_JSON.as_bytes().to_vec(),
            vec![header("X-WP-TotalPages", "50")],
        ),
        http_ok_with_headers(
            WP_LIST_PAGE_2_JSON.as_bytes().to_vec(),
            vec![header("X-WP-TotalPages", "50")],
        ),
    ]);
    let items = list_shows_with_limits(&transport, TEST_NO_DELAY, 2)
        .await
        .expect("capped list");
    assert_eq!(transport.requests().len(), 2, "never asks past the cap");
    assert_eq!(items.len(), 17);
}

#[tokio::test]
async fn list_shows_gives_up_on_empty_page_before_total_pages() {
    let transport = ScriptedTransport::new(vec![
        http_ok_with_headers(
            WP_REST_JSON.as_bytes().to_vec(),
            vec![header("X-WP-TotalPages", "5")],
        ),
        http_ok_with_headers("[]", vec![header("X-WP-TotalPages", "5")]),
    ]);
    let items = list_shows_with(&transport, TEST_NO_DELAY)
        .await
        .expect("stops on empty page");
    assert_eq!(transport.requests().len(), 2);
    assert_eq!(items.len(), 16);
}

#[tokio::test]
async fn list_shows_http_error_retries_then_reports_context() {
    let transport = ScriptedTransport::new(vec![
        http_status(500, "server error"),
        http_status(500, "server error"),
        http_status(500, "server error"),
    ]);
    let error = list_shows_with(&transport, TEST_NO_DELAY)
        .await
        .expect_err("500 fails with context");
    assert_eq!(error.code, ErrorCode::ListFailed);
    let text = error.to_string();
    assert!(text.contains("list_failed"), "text={text}");
    assert!(text.contains("page=1"), "text={text}");
    assert!(text.contains("500"), "text={text}");
    assert_eq!(transport.requests().len(), 3, "GET retried twice");
}

#[tokio::test]
async fn list_shows_404_is_not_retried() {
    let transport = ScriptedTransport::new(vec![http_status(404, "not found")]);
    let error = list_shows_with(&transport, TEST_NO_DELAY)
        .await
        .expect_err("404 fails");
    assert_eq!(error.code, ErrorCode::ListFailed);
    assert!(error.to_string().contains("404"), "error={error}");
    assert_eq!(transport.requests().len(), 1);
}

#[tokio::test]
async fn list_shows_invalid_json_reports_parse_failed_with_page() {
    let transport = ScriptedTransport::new(vec![http_ok("not json")]);
    let error = list_shows_with(&transport, TEST_NO_DELAY)
        .await
        .expect_err("invalid json fails");
    assert_eq!(error.code, ErrorCode::ParseFailed);
    assert!(error.to_string().contains("page=1"), "error={error}");
}

// ---------------------------------------------------------------------------
// WP REST incremental updates tests (video_source_1_fetch_updates)
// ---------------------------------------------------------------------------

fn query_pairs_of(url: &str) -> HashMap<String, String> {
    let parsed = url::Url::parse(url).unwrap();
    parsed.query_pairs().into_owned().collect()
}

#[tokio::test]
async fn updates_parses_fixture_dedupes_and_reports_latest_modified() {
    let transport = ScriptedTransport::new(vec![http_ok(WP_REST_UPDATES_JSON.as_bytes().to_vec())]);
    let page = fetch_updates_with(&transport, TEST_NO_DELAY, Some("2026-12-27T00:00:00"))
        .await
        .expect("updates page");
    assert_eq!(
        page.shows.len(),
        3,
        "duplicate slug is dropped, unparseable keeps entry"
    );
    assert_eq!(page.shows[0].slug, "nghich-thien-chi-ton");
    assert_eq!(page.shows[1].slug, "tien-nghich");
    assert_eq!(page.shows[1].title, "Tiên Nghịch");
    assert_eq!(page.shows[2].slug, "khong-ro-ngay");
    assert_eq!(
        page.shows[1].modified.as_deref(),
        Some("2026-12-28T11:18:42")
    );
    assert_eq!(
        page.latest_modified.as_deref(),
        Some("2026-12-28T11:18:42"),
        "latest modified is the max parseable ISO timestamp"
    );
    let requests = transport.requests();
    assert_eq!(
        requests.len(),
        1,
        "single page is enough for incremental updates"
    );
    let req = &requests[0];
    assert_eq!(req.method, "GET");
    assert!(req.url.starts_with(WP_REST_POSTS_URL));
    assert_eq!(req.header_value("Accept"), Some("application/json"));
    let pairs = query_pairs_of(&req.url);
    assert_eq!(pairs.get("orderby").map(String::as_str), Some("modified"));
    assert_eq!(pairs.get("order").map(String::as_str), Some("desc"));
    assert_eq!(pairs.get("per_page").map(String::as_str), Some("100"));
    assert_eq!(
        pairs.get("_fields").map(String::as_str),
        Some("id,modified,date,link,title,yoast_head_json.og_image")
    );
    assert_eq!(
        pairs.get("modified_after").map(String::as_str),
        Some("2026-12-27T00:00:00")
    );
}

#[tokio::test]
async fn updates_without_modified_after_omits_param_and_handles_empty_page() {
    let transport = ScriptedTransport::new(vec![
        http_ok("[]"),
        http_ok(WP_REST_UPDATES_JSON.as_bytes().to_vec()),
    ]);
    let empty = fetch_updates_with(&transport, TEST_NO_DELAY, None)
        .await
        .expect("empty page");
    assert!(empty.shows.is_empty());
    assert_eq!(empty.latest_modified, None);

    let full = fetch_updates_with(&transport, TEST_NO_DELAY, Some("   "))
        .await
        .expect("blank cursor is treated as none");
    assert_eq!(full.shows.len(), 3);
    let requests = transport.requests();
    assert_eq!(requests.len(), 2);
    for req in &requests {
        let pairs = query_pairs_of(&req.url);
        assert!(!pairs.contains_key("modified_after"), "url={}", req.url);
    }
}

#[tokio::test]
async fn updates_rejects_invalid_modified_after_before_network() {
    let transport = ScriptedTransport::new(vec![]);
    let error = fetch_updates_with(&transport, TEST_NO_DELAY, Some("yesterday; drop"))
        .await
        .expect_err("invalid cursor rejected");
    assert_eq!(error.code, ErrorCode::InvalidInput);
    assert!(error.to_string().contains("invalid_input"), "error={error}");
    assert!(
        transport.requests().is_empty(),
        "never touches the network for an invalid cursor"
    );
}

#[tokio::test]
async fn updates_latest_modified_compares_timezones_and_falls_back_to_first() {
    let mixed = r#"[
      {"id": 1, "modified": "2026-12-28T11:00:00+07:00", "link": "https://hhpanda.st/a", "title": {"rendered": "A"}},
      {"id": 2, "modified": "2026-12-28T05:00:00Z", "link": "https://hhpanda.st/b", "title": {"rendered": "B"}}
    ]"#;
    let transport = ScriptedTransport::new(vec![http_ok(mixed)]);
    let page = fetch_updates_with(&transport, TEST_NO_DELAY, None)
        .await
        .expect("mixed timezone page");
    // 11:00+07:00 == 04:00Z, so 05:00Z is later even though it sorts earlier as text.
    assert_eq!(
        page.latest_modified.as_deref(),
        Some("2026-12-28T05:00:00Z")
    );

    let garbage = r#"[
      {"id": 1, "modified": "zzz-first", "link": "https://hhpanda.st/a", "title": {"rendered": "A"}},
      {"id": 2, "modified": "zzz-second", "link": "https://hhpanda.st/b", "title": {"rendered": "B"}}
    ]"#;
    let transport = ScriptedTransport::new(vec![http_ok(garbage)]);
    let page = fetch_updates_with(&transport, TEST_NO_DELAY, None)
        .await
        .expect("unparseable timestamps");
    assert_eq!(
        page.latest_modified.as_deref(),
        Some("zzz-first"),
        "without any parseable timestamp the first item in order-desc wins"
    );
}

#[tokio::test]
async fn updates_paginates_while_total_pages_reports_more() {
    let transport = ScriptedTransport::new(vec![
        http_ok_with_headers(
            WP_REST_UPDATES_JSON.as_bytes().to_vec(),
            vec![header("X-WP-TotalPages", "2")],
        ),
        http_ok_with_headers(
            WP_LIST_PAGE_2_JSON.as_bytes().to_vec(),
            vec![header("x-wp-totalpages", "2")],
        ),
    ]);
    let page = fetch_updates_with(&transport, TEST_NO_DELAY, Some("2026-01-01T00:00:00"))
        .await
        .expect("paginated updates");
    assert_eq!(page.shows.len(), 5, "3 fixture + 2 new page-2 shows");
    assert_eq!(
        page.shows.last().map(|item| item.slug.as_str()),
        Some("tien-nghich-movie-thi-tien-chi-chien")
    );
    assert_eq!(page.latest_modified.as_deref(), Some("2026-12-28T11:18:42"));
    let requests = transport.requests();
    assert_eq!(requests.len(), 2);
    for (index, req) in requests.iter().enumerate() {
        let pairs = query_pairs_of(&req.url);
        assert_eq!(
            pairs.get("page").map(String::as_str),
            Some((index + 1).to_string().as_str())
        );
        assert_eq!(
            pairs.get("modified_after").map(String::as_str),
            Some("2026-01-01T00:00:00")
        );
    }
}

#[tokio::test]
async fn updates_stops_at_safe_page_cap() {
    let transport = ScriptedTransport::new(vec![
        http_ok_with_headers(
            WP_REST_UPDATES_JSON.as_bytes().to_vec(),
            vec![header("X-WP-TotalPages", "50")],
        ),
        http_ok_with_headers(
            WP_LIST_PAGE_2_JSON.as_bytes().to_vec(),
            vec![header("X-WP-TotalPages", "50")],
        ),
    ]);
    let page = fetch_updates_with_limits(&transport, TEST_NO_DELAY, None, 2)
        .await
        .expect("capped updates");
    assert_eq!(transport.requests().len(), 2, "never asks past the cap");
    assert_eq!(page.shows.len(), 5);
}

#[tokio::test]
async fn updates_http_error_retries_then_reports_list_failed() {
    let transport = ScriptedTransport::new(vec![
        http_status(500, "server error"),
        http_status(500, "server error"),
        http_status(500, "server error"),
    ]);
    let error = fetch_updates_with(&transport, TEST_NO_DELAY, None)
        .await
        .expect_err("500 fails with context");
    assert_eq!(error.code, ErrorCode::ListFailed);
    let text = error.to_string();
    assert!(text.contains("list_failed"), "text={text}");
    assert!(text.contains("fetch_updates"), "text={text}");
    assert!(text.contains("500"), "text={text}");
    assert_eq!(transport.requests().len(), 3, "GET retried twice");
}

#[tokio::test]
async fn updates_404_is_not_retried_and_invalid_json_reports_parse_failed() {
    let transport = ScriptedTransport::new(vec![http_status(404, "not found")]);
    let error = fetch_updates_with(&transport, TEST_NO_DELAY, None)
        .await
        .expect_err("404 fails");
    assert_eq!(error.code, ErrorCode::ListFailed);
    assert!(error.to_string().contains("404"), "error={error}");
    assert_eq!(transport.requests().len(), 1);

    let transport = ScriptedTransport::new(vec![http_ok("not json")]);
    let error = fetch_updates_with(&transport, TEST_NO_DELAY, None)
        .await
        .expect_err("invalid json fails");
    assert_eq!(error.code, ErrorCode::ParseFailed);
    assert!(error.to_string().contains("page=1"), "error={error}");
}

// ---------------------------------------------------------------------------
// Permanent cover cache tests
// ---------------------------------------------------------------------------

use super::cover::{
    cache_cover_in, read_cover_from_root, CoverFetchResponse, CoverFetcher, CoverReadError,
    ReqwestCoverFetcher, MAX_COVER_BYTES,
};

struct ScriptedCoverFetcher {
    plan: Mutex<VecDeque<Result<CoverFetchResponse, TransportError>>>,
    urls: Mutex<Vec<String>>,
}

impl ScriptedCoverFetcher {
    fn new(plan: Vec<Result<CoverFetchResponse, TransportError>>) -> Self {
        Self {
            plan: Mutex::new(plan.into()),
            urls: Mutex::new(Vec::new()),
        }
    }

    fn urls(&self) -> Vec<String> {
        self.urls.lock().expect("urls lock").clone()
    }
}

impl CoverFetcher for ScriptedCoverFetcher {
    fn fetch(
        &self,
        url: &str,
    ) -> Pin<Box<dyn Future<Output = Result<CoverFetchResponse, TransportError>> + Send + '_>> {
        self.urls.lock().expect("urls lock").push(url.to_string());
        let next = self
            .plan
            .lock()
            .expect("plan lock")
            .pop_front()
            .expect("unexpected cover request: scripted plan is empty");
        Box::pin(async move { next })
    }
}

fn cover_response(status: u16, content_type: Option<&str>, body: Vec<u8>) -> CoverFetchResponse {
    CoverFetchResponse {
        status,
        content_type: content_type.map(str::to_string),
        content_length: None,
        body,
    }
}

fn fake_jpeg() -> Vec<u8> {
    vec![0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, b'J', b'F', b'I', b'F']
}

fn fake_png() -> Vec<u8> {
    vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00]
}

fn fake_webp() -> Vec<u8> {
    let mut bytes = Vec::new();
    bytes.extend_from_slice(b"RIFF");
    bytes.extend_from_slice(&[0x24, 0x00, 0x00, 0x00]);
    bytes.extend_from_slice(b"WEBPVP8 ");
    bytes
}

fn temp_cover_root(name: &str) -> std::path::PathBuf {
    let root = std::env::temp_dir().join(format!(
        "drplay-hhpanda-cover-test-{}-{name}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&root);
    root
}

#[tokio::test]
async fn cover_cache_downloads_once_writes_file_and_reuses_without_network() {
    let root = temp_cover_root("download-reuse");
    let jpeg = fake_jpeg();
    let fetcher = ScriptedCoverFetcher::new(vec![Ok(cover_response(
        200,
        Some("image/jpeg; charset=binary"),
        jpeg.clone(),
    ))]);
    let url = "https://hhpanda.st/wp-content/uploads/2026/12/cover.jpg";

    let first = cache_cover_in(&root, &fetcher, "tien-nghich", url)
        .await
        .expect("first cache downloads");
    assert_eq!(first, root.join("tien-nghich.jpg"));
    assert_eq!(std::fs::read(&first).expect("written cover"), jpeg);
    assert_eq!(fetcher.urls(), vec![url.to_string()]);
    assert_eq!(
        std::fs::read_dir(&root)
            .expect("root exists")
            .filter_map(Result::ok)
            .filter(|entry| entry.file_name().to_string_lossy().ends_with(".tmp"))
            .count(),
        0,
        "atomic write must not leave a .tmp file"
    );

    let second = cache_cover_in(&root, &fetcher, "tien-nghich", url)
        .await
        .expect("second call reuses");
    assert_eq!(second, first);
    assert_eq!(fetcher.urls().len(), 1, "reuse must not hit the network");
    assert_eq!(std::fs::read(&second).expect("cover kept"), jpeg);

    // A file with another allowed extension is also reused untouched.
    std::fs::create_dir_all(&root).unwrap();
    let existing = root.join("da-co.png");
    std::fs::write(&existing, &fake_png()).unwrap();
    let no_network = ScriptedCoverFetcher::new(Vec::new());
    let reused = cache_cover_in(&root, &no_network, "da-co", url)
        .await
        .expect("existing ext reused");
    assert_eq!(reused, existing);
    assert!(no_network.urls().is_empty());

    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn cover_cache_rejects_bad_slug_and_url_without_network() {
    let root = temp_cover_root("bad-input");
    for slug in [
        "",
        "../x",
        "a/b",
        "a b",
        "a.b",
        &"a".repeat(201),
        "tien-nghich\u{0000}",
    ] {
        let fetcher = ScriptedCoverFetcher::new(Vec::new());
        let error = cache_cover_in(&root, &fetcher, slug, "https://hhpanda.st/a.jpg")
            .await
            .expect_err("bad slug rejected");
        assert_eq!(error.code, ErrorCode::InvalidInput, "slug={slug:?}");
        assert!(fetcher.urls().is_empty(), "slug={slug:?}");
    }
    for url in [
        "",
        "http://hhpanda.st/a.jpg",
        "https://evil.example/a.jpg",
        "file:///c:/a.jpg",
        "https://hhpanda.st:8443/a.jpg",
        "https://user@hhpanda.st/a.jpg",
        "javascript:alert(1)",
    ] {
        let fetcher = ScriptedCoverFetcher::new(Vec::new());
        let error = cache_cover_in(&root, &fetcher, "tien-nghich", url)
            .await
            .expect_err("bad url rejected");
        assert_eq!(error.code, ErrorCode::InvalidInput, "url={url:?}");
        assert!(fetcher.urls().is_empty(), "url={url:?}");
    }
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn cover_cache_sniffs_png_and_webp_bytes() {
    let root = temp_cover_root("sniff");
    let fetcher = ScriptedCoverFetcher::new(vec![
        Ok(cover_response(200, Some("image/png"), fake_png())),
        Ok(cover_response(200, Some("image/webp"), fake_webp())),
    ]);
    let png = cache_cover_in(&root, &fetcher, "phim-png", "https://hhpanda.st/a.jpg")
        .await
        .expect("png cached");
    assert_eq!(png, root.join("phim-png.png"));
    let webp = cache_cover_in(&root, &fetcher, "phim-webp", "https://hhpanda.st/a.png")
        .await
        .expect("webp cached");
    assert_eq!(webp, root.join("phim-webp.webp"));
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn cover_cache_rejects_non_image_oversize_empty_and_network_failures() {
    let root = temp_cover_root("reject");
    let url = "https://hhpanda.st/a.jpg";

    let cases = [
        (
            "html content-type",
            cover_response(200, Some("text/html"), fake_jpeg()),
        ),
        (
            "image content-type but html bytes",
            cover_response(
                200,
                Some("image/jpeg"),
                b"<html>not an image</html>".to_vec(),
            ),
        ),
        (
            "empty body",
            cover_response(200, Some("image/jpeg"), Vec::new()),
        ),
        (
            "svg image rejected",
            cover_response(
                200,
                Some("image/svg+xml"),
                b"<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>".to_vec(),
            ),
        ),
    ];
    for (label, response) in cases {
        let fetcher = ScriptedCoverFetcher::new(vec![Ok(response)]);
        let error = cache_cover_in(&root, &fetcher, "bad", url)
            .await
            .expect_err(label);
        assert!(
            matches!(error.code, ErrorCode::CoverFailed | ErrorCode::InvalidInput),
            "{label}: {error}"
        );
    }

    let mut oversize = fake_jpeg();
    oversize.resize(MAX_COVER_BYTES + 1, 0);
    let fetcher =
        ScriptedCoverFetcher::new(vec![Ok(cover_response(200, Some("image/jpeg"), oversize))]);
    let error = cache_cover_in(&root, &fetcher, "too-big", url)
        .await
        .expect_err("oversize rejected");
    assert_eq!(error.code, ErrorCode::CoverFailed);
    assert!(error.to_string().contains("size"), "error={error}");

    // Timeout retries twice (bounded) then fails with context.
    let fetcher = ScriptedCoverFetcher::new(vec![
        Err(TransportError::new(TransportErrorKind::Timeout, "slow")),
        Err(TransportError::new(TransportErrorKind::Timeout, "slow")),
        Err(TransportError::new(TransportErrorKind::Timeout, "slow")),
    ]);
    let error = cache_cover_in(&root, &fetcher, "timeout", url)
        .await
        .expect_err("timeout fails");
    assert_eq!(error.code, ErrorCode::CoverFailed);
    assert!(error.to_string().contains("timeout"), "error={error}");
    assert_eq!(fetcher.urls().len(), 3, "initial + 2 retries");

    // 5xx retries twice; 404 is permanent (no retry).
    let fetcher = ScriptedCoverFetcher::new(vec![
        Ok(cover_response(503, None, Vec::new())),
        Ok(cover_response(503, None, Vec::new())),
        Ok(cover_response(503, None, Vec::new())),
    ]);
    let error = cache_cover_in(&root, &fetcher, "busy", url)
        .await
        .expect_err("503 fails");
    assert_eq!(error.code, ErrorCode::CoverFailed);
    assert_eq!(fetcher.urls().len(), 3);

    let fetcher = ScriptedCoverFetcher::new(vec![Ok(cover_response(404, None, Vec::new()))]);
    let error = cache_cover_in(&root, &fetcher, "missing", url)
        .await
        .expect_err("404 fails");
    assert_eq!(error.code, ErrorCode::CoverNotFound);
    assert_eq!(error.code.as_str(), "cover_not_found");
    assert_eq!(fetcher.urls().len(), 1);

    for status in [404u16, 410] {
        let fetcher = ScriptedCoverFetcher::new(vec![Ok(cover_response(status, None, Vec::new()))]);
        let error = cache_cover_in(&root, &fetcher, "gone", url)
            .await
            .expect_err("404/410 is a permanent miss");
        assert_eq!(error.code, ErrorCode::CoverNotFound);
        assert_eq!(fetcher.urls().len(), 1, "status {status} must not retry");
    }

    for slug in ["bad", "too-big", "timeout", "busy", "missing"] {
        assert!(
            !root.join(format!("{slug}.jpg")).exists(),
            "{slug} must not be written"
        );
    }
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn cover_read_serves_only_valid_files_under_root() {
    let root = temp_cover_root("read");
    std::fs::create_dir_all(&root).unwrap();
    let jpeg = fake_jpeg();
    std::fs::write(root.join("tien-nghich.jpg"), &jpeg).unwrap();

    let (bytes, mime) =
        read_cover_from_root(&root, &root.join("tien-nghich.jpg").to_string_lossy())
            .expect("serves cached cover");
    assert_eq!(bytes, jpeg);
    assert_eq!(mime, "image/jpeg");

    // Absolute path pointing elsewhere still resolves to the validated file
    // name under the trusted root (no escape) or fails as bad path.
    for bad in [
        "",
        "../secret.jpg",
        "tien-nghich.exe",
        "tien nghich.jpg",
        "tien-nghich.jpg/..",
    ] {
        let error = read_cover_from_root(&root, bad).expect_err("bad path rejected");
        assert!(
            matches!(error, CoverReadError::BadPath | CoverReadError::NotFound),
            "bad={bad}"
        );
    }
    let missing = read_cover_from_root(&root, "khong-co.png").expect_err("missing");
    assert!(matches!(missing, CoverReadError::NotFound));
    let _ = std::fs::remove_dir_all(&root);
}

fn real_jpeg_cover(width: u32, height: u32) -> Vec<u8> {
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
async fn cover_cache_resizes_large_image_to_thumb_and_prefers_thumb() {
    let root = temp_cover_root("resize-thumb");
    let big = real_jpeg_cover(1024, 512);
    let fetcher = ScriptedCoverFetcher::new(vec![Ok(cover_response(
        200,
        Some("image/jpeg"),
        big.clone(),
    ))]);
    let url = "https://hhpanda.st/wp-content/uploads/2026/12/big.jpg";
    let thumb = cache_cover_in(&root, &fetcher, "phim-lon", url)
        .await
        .expect("large cover cached");
    assert_eq!(thumb, root.join("phim-lon.thumb.jpg"));
    assert!(
        !root.join("phim-lon.jpg").exists(),
        "original must not be kept"
    );
    let bytes = std::fs::read(&thumb).expect("thumb written");
    assert_ne!(bytes, big);
    let img = image::load_from_memory(&bytes).expect("thumb is decodable");
    assert_eq!((img.width(), img.height()), (256, 128));

    let no_network = ScriptedCoverFetcher::new(Vec::new());
    let reused = cache_cover_in(&root, &no_network, "phim-lon", url)
        .await
        .expect("thumb reused");
    assert_eq!(reused, thumb);
    assert!(no_network.urls().is_empty());

    // A legacy original next to a thumb never wins over the thumb.
    std::fs::write(root.join("phim-lon.jpg"), &big).unwrap();
    let still_thumb = cache_cover_in(&root, &no_network, "phim-lon", url)
        .await
        .expect("thumb preferred");
    assert_eq!(still_thumb, thumb);
    assert!(no_network.urls().is_empty());
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn cover_cache_keeps_small_image_bytes_unchanged() {
    let root = temp_cover_root("small-unchanged");
    let small = real_jpeg_cover(200, 100);
    let fetcher = ScriptedCoverFetcher::new(vec![Ok(cover_response(
        200,
        Some("image/jpeg"),
        small.clone(),
    ))]);
    let url = "https://hhpanda.st/wp-content/uploads/2026/12/small.jpg";
    let path = cache_cover_in(&root, &fetcher, "phim-nho", url)
        .await
        .expect("small cover cached");
    assert_eq!(path, root.join("phim-nho.jpg"));
    assert_eq!(std::fs::read(&path).unwrap(), small);
    assert!(!root.join("phim-nho.thumb.jpg").exists());
    let _ = std::fs::remove_dir_all(&root);
}

// ---------------------------------------------------------------------------
// Live tests (network; run with `-- --ignored --nocapture`)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "hits live hhpanda.st"]
async fn live_list_shows() {
    let items = video_source_1_list_shows()
        .await
        .expect("live list shows command");
    println!("LIVE list shows: {} items", items.len());
    for item in items.iter().take(5) {
        println!(
            "  id={} title={} modified={:?}",
            item.id, item.title, item.modified
        );
    }
    assert!(!items.is_empty());
    assert!(items
        .iter()
        .all(|item| item.id.starts_with("vs1_") && !item.id.contains("hhpanda")));
}

#[tokio::test]
#[ignore = "hits live hhpanda.st"]
async fn live_cache_cover_downloads_real_image() {
    let items = super::resolve::list_shows().await.expect("live list shows");
    let show = items
        .iter()
        .find(|item| item.thumbnail.is_some())
        .expect("live list has a show with thumbnail");
    let url = show.thumbnail.clone().expect("thumbnail");
    println!(
        "LIVE cover source: slug={} url={} (list has {}/{} thumbnails)",
        show.slug,
        url,
        items.iter().filter(|item| item.thumbnail.is_some()).count(),
        items.len()
    );
    let root = temp_cover_root("live");
    let fetcher = ReqwestCoverFetcher::new().expect("cover client");
    let path = cache_cover_in(&root, &fetcher, &show.slug, &url)
        .await
        .expect("live cover cached");
    let bytes = std::fs::read(&path).expect("cached cover bytes");
    let magic: String = bytes.iter().take(12).map(|b| format!("{b:02x}")).collect();
    println!(
        "LIVE cover cached: file={} bytes={} magic={}",
        path.display(),
        bytes.len(),
        magic
    );
    assert!(bytes.len() > 0, "cached cover must be non-empty");
    assert!(
        bytes.starts_with(&[0xFF, 0xD8, 0xFF])
            || bytes.starts_with(&[0x89, b'P', b'N', b'G'])
            || (bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP")
            || (bytes.len() >= 12 && &bytes[4..8] == b"ftyp"),
        "magic must be a supported image, got {magic}"
    );
    // Second call reuses the file without network and keeps identical bytes.
    let again = cache_cover_in(&root, &fetcher, &show.slug, &url)
        .await
        .expect("reuse");
    assert_eq!(again, path);
    assert_eq!(std::fs::read(&again).expect("kept bytes"), bytes);
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
#[ignore = "hits live hhpanda.st"]
async fn live_fetch_updates() {
    let page = super::resolve::fetch_updates(None)
        .await
        .expect("live fetch updates");
    println!(
        "LIVE fetch updates: {} shows latestModified={:?}",
        page.shows.len(),
        page.latest_modified
    );
    for show in page.shows.iter().take(5) {
        println!(
            "  slug={} title={} modified={:?}",
            show.slug, show.title, show.modified
        );
    }
    assert!(!page.shows.is_empty());
    assert!(page.latest_modified.is_some());
}

#[tokio::test]
#[ignore = "hits live hhpanda.st"]
async fn live_search_shows() {
    let items = super::resolve::search_shows("tien nghich")
        .await
        .expect("live search");
    println!("LIVE search 'tien nghich': {} items", items.len());
    for item in items.iter().take(5) {
        println!("  slug={} title={} url={}", item.slug, item.title, item.url);
    }
    assert!(!items.is_empty());
    assert!(items.iter().any(|item| item.slug == "tien-nghich"));
}

#[tokio::test]
#[ignore = "hits live hhpanda.st"]
async fn live_fetch_show() {
    let detail = super::resolve::fetch_show("https://hhpanda.st/tien-nghich")
        .await
        .expect("live fetch show");
    println!(
        "LIVE show slug={} title={} postId={:?} episodes={}",
        detail.slug,
        detail.title,
        detail.post_id,
        detail.episodes.len()
    );
    assert!(detail.episodes.len() > 100);
    assert!(detail
        .episodes
        .iter()
        .any(|episode| episode.ep == "tap-173" && episode.sv == 1));
}

#[tokio::test]
#[ignore = "hits live hhpanda.st"]
async fn live_resolve_1080_sv1_and_sv2() {
    let detail = super::resolve::fetch_show("tien-nghich")
        .await
        .expect("show");
    let post_id = detail.post_id.clone().expect("post id from episodes");
    for sv in [1u8, 2u8] {
        let episode = detail
            .episodes
            .iter()
            .find(|episode| episode.ep == "tap-173" && episode.sv == sv)
            .unwrap_or_else(|| panic!("tap-173 sv{sv} missing"));
        match super::resolve::resolve_stream(&post_id, &episode.ep, sv, "1080").await {
            Ok(result) => {
                println!(
                    "LIVE resolve 1080 sv{sv}: engine={} qtype={} videoId={} playlists={} parts={} keys={} squarePixels={:?} title={:?}",
                    result.engine,
                    result.qtype,
                    result.video_id,
                    result.playlists.len(),
                    result.parts.len(),
                    result.keys,
                    result.square_pixels,
                    result.title
                );
                assert!(!result.engine.is_empty());
                assert!(
                    result.engine == "parts" && !result.parts.is_empty()
                        || (result.engine == "mse" || result.engine == "native")
                            && !result.playlists.is_empty()
                );
            }
            Err(error) => panic!("LIVE resolve 1080 sv{sv} failed: {error}"),
        }
    }
}

#[tokio::test]
#[ignore = "hits live hhpanda.st"]
async fn live_resolve_4k() {
    let detail = super::resolve::fetch_show("tien-nghich")
        .await
        .expect("show");
    let post_id = detail.post_id.clone().expect("post id from episodes");
    let episode = detail
        .episodes
        .iter()
        .find(|episode| episode.ep == "tap-173" && episode.sv == 1)
        .expect("tap-173 sv1");
    match super::resolve::resolve_stream(&post_id, &episode.ep, 1, "4k").await {
        Ok(result) => {
            println!(
                "LIVE resolve 4k sv1: engine={} qtype={} videoId={} playlists={} parts={} squarePixels={:?} title={:?}",
                result.engine,
                result.qtype,
                result.video_id,
                result.playlists.len(),
                result.parts.len(),
                result.square_pixels,
                result.title
            );
            assert!(
                result.engine == "mse" || result.engine == "native" || result.engine == "parts"
            );
        }
        Err(error) => panic!("LIVE resolve 4k failed: {error}"),
    }
}

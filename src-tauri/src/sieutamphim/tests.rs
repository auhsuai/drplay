//! Offline tests for the sieutamphim resolver (plus `#[ignore]` live tests).
//!
//! Fixtures under `tests/fixtures/` were captured live on 2026-12-28:
//! show/episode excerpts, embed pages (hx + kp), Abyss v5 page + decrypted
//! media JSON, sitemap excerpt, live-search JSON, and a synthetic portal page
//! (the real portal timed out during this session).

use std::collections::VecDeque;
use std::future::Future;
use std::pin::Pin;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;

use super::base_url::{self, BaseUrlCache, BASE_CACHE_TTL};
use super::client::{
    self, send_with_retry, HttpRequest, HttpResponse, RetryPolicy, StpTransport, TransportError,
    TransportErrorKind,
};
use super::crypto;
use super::error::ErrorCode;
use super::parse;
use super::resolve;

const ABYSS_PAGE_HTML: &str = include_str!("tests/fixtures/abyss_page.html");
const ABYSS_MEDIA_JSON: &str = include_str!("tests/fixtures/abyss_media.json");
const EMBED_HX_HTML: &str = include_str!("tests/fixtures/embed_hx.html");
const EMBED_KP_HTML: &str = include_str!("tests/fixtures/embed_kp.html");
const SHOW_HTML: &str = include_str!("tests/fixtures/show_7vien_excerpt.html");
const EP_HX_HTML: &str = include_str!("tests/fixtures/ep_hx_excerpt.html");
const EP_KP_HTML: &str = include_str!("tests/fixtures/ep_kp_excerpt.html");
const SITEMAP_XML: &str = include_str!("tests/fixtures/sitemap_excerpt.xml");
const SITEMAP_UPDATES_XML: &str = include_str!("tests/fixtures/sitemap_updates.xml");
const SEARCH_JSON: &str = include_str!("tests/fixtures/search_conan.json");
const PORTAL_HTML: &str = include_str!("tests/fixtures/portal_sample.html");

fn decode_token(token: &str, size: u64) -> String {
    let outer = crypto::b64_decode_loose(token).expect("outer token base64");
    let inner = String::from_utf8(outer).expect("inner token ascii");
    let mut ct = crypto::b64_decode_loose(&inner).expect("inner token base64");
    let key = crypto::md5_hex_ascii(&crypto::digit_bytes(size));
    crypto::aes_ctr_xor(&key, &mut ct);
    String::from_utf8(ct).expect("plaintext utf8")
}

// ---------------------------------------------------------------------------
// Token + crypto vectors (Python PoC cross-check)
// ---------------------------------------------------------------------------

#[test]
fn fetch_show_lookup_distinguishes_format_unknown_and_accepts_canonical() {
    let id = crate::source_registry::register_stp_show("fetch-show-lookup-test", None, None);
    assert!(super::lookup_stp_show(&id).is_ok());

    let format = super::lookup_stp_show("vs2_0123456789abcdef")
        .expect_err("legacy fallback id must be rejected");
    assert_eq!(format.code, ErrorCode::InvalidIdFormat);
    assert!(
        format
            .to_string()
            .starts_with("invalid_id_format [show_id]"),
        "format error={format}"
    );

    let unknown = super::lookup_stp_show("vs2_ffffffffffffffffffffffff")
        .expect_err("canonical missing id must be unknown");
    assert_eq!(unknown.code, ErrorCode::UnknownShowId);
    assert!(
        unknown.to_string().starts_with("unknown_show_id [show_id]"),
        "unknown error={unknown}"
    );
}

#[test]
fn chunk_token_matches_poc_vector_for_1080p_episode() {
    let size = 1_198_831_499;
    let token = crypto::chunk_token(16_128_757, 5, size, 16_777_216, 0);
    assert_eq!(
        token,
        "UWdxV01WazB2dVZNdWVleVlEU3BhWnplUzh4U0tiaU81Vm1PeXAwR3h5K1pHSk9wRkE"
    );
    assert_eq!(
        decode_token(&token, size),
        "/mp4/16128757/5/1198831499/16777216/0"
    );
}

#[test]
fn full_file_token_matches_poc_vector_for_1080p_episode() {
    let size = 1_198_831_499;
    let token = crypto::full_file_token(16_128_757, 5, size, "dhvqY2C1b");
    assert_eq!(
        token,
        "UWdxV01WazB2dVZNdWVleVlEU3BhWnplUzh4U0tiaU81Vm1lalpaVm1HN2FjSmZGRlFz"
    );
    assert_eq!(
        decode_token(&token, size),
        "/mp4/16128757/5/1198831499?v=dhvqY2C1b"
    );
}

#[test]
fn token_uses_digit_bytes_not_ascii_digits_for_size_password() {
    let size = 120_766_125;
    let token = crypto::chunk_token(21_416_624, 2, size, 16_777_216, 0);
    assert_eq!(
        token,
        "STlYMUROYVNyY29MU3dORVc1SFB4TkRqQ1EzY1lGdC94dnFvZHpWRDIwQlcvWk9C"
    );
    let ascii_md5 = crypto::md5_hex_ascii(size.to_string().as_bytes());
    let digit_md5 = crypto::md5_hex_ascii(&crypto::digit_bytes(size));
    assert_ne!(ascii_md5, digit_md5);
    assert_eq!(crypto::digit_bytes(size)[..3], [1, 2, 0]);
}

#[test]
fn decrypt_media_matches_fixture_json() {
    let datas_b64 = extract_quoted_after(ABYSS_PAGE_HTML, "const datas");
    let datas_raw = STANDARD.decode(datas_b64).expect("datas base64");
    let datas_latin1: String = datas_raw.iter().map(|&byte| byte as char).collect();
    let datas: serde_json::Value = serde_json::from_str(&datas_latin1).expect("datas json");
    let slug = datas["slug"].as_str().expect("slug");
    let md5_id = datas["md5_id"].to_string();
    let user_id = datas["user_id"].to_string();
    let media_text = datas["media"].as_str().expect("media");
    assert!(media_text.chars().all(|ch| (ch as u32) <= 0xFF));
    let cipher: Vec<u8> = media_text.chars().map(|ch| ch as u8).collect();
    let key_material = format!("{user_id}:{slug}:{md5_id}");
    assert_eq!(key_material, "709:dhvqY2C1b:16128757");
    let plain = crypto::decrypt_media(&key_material, &cipher);
    let decrypted: serde_json::Value =
        serde_json::from_slice(&plain).expect("decrypted media json");
    let fixture: serde_json::Value =
        serde_json::from_str(ABYSS_MEDIA_JSON).expect("fixture media json");
    assert_eq!(decrypted, fixture);
    assert_eq!(decrypted["mp4"]["sources"].as_array().unwrap().len(), 4);
    assert_eq!(decrypted["services"].as_array().unwrap().len(), 60);
}

// ---------------------------------------------------------------------------
// Parse tests (checkpoint B)
// ---------------------------------------------------------------------------

fn rot13(text: &str) -> String {
    text.chars()
        .map(|ch| match ch {
            'a'..='z' => (((ch as u8 - b'a' + 13) % 26) + b'a') as char,
            'A'..='Z' => (((ch as u8 - b'A' + 13) % 26) + b'A') as char,
            _ => ch,
        })
        .collect()
}

fn b64_rot13(url: &str) -> String {
    STANDARD.encode(rot13(url).as_bytes())
}

fn gzip_bytes(data: &[u8]) -> Vec<u8> {
    use flate2::write::GzEncoder;
    use flate2::Compression;
    use std::io::Write;

    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    encoder.write_all(data).expect("gzip write");
    encoder.finish().expect("gzip finish")
}

#[test]
fn embed_hx_fixture_decodes_payload_to_abyss_slug() {
    let player = parse::extract_player_url_from_embed(EMBED_HX_HTML).expect("player url");
    assert_eq!(player, "https://short.ink/QyU88rL3Q?autoplay=1");
    assert_eq!(
        parse::extract_abyss_slug(&player).as_deref(),
        Some("QyU88rL3Q")
    );
}

#[test]
fn embed_kp_fixture_decodes_payload_to_kp_m3u8() {
    let player = parse::extract_player_url_from_embed(EMBED_KP_HTML).expect("player url");
    assert_eq!(
        player,
        "https://s6.kkphimplayer6.com/20260129/aYTio0JA/index.m3u8?autoplay=1"
    );
    let normalized = parse::normalize_kp_m3u8_url(&player).expect("normalized kp url");
    assert_eq!(
        normalized,
        "https://s6.kkphimplayer6.com/20260129/aYTio0JA/index.m3u8"
    );
}

#[test]
fn abyss_slug_accepts_short_domains_abyssplayer_and_missing_slash() {
    let cases = [
        ("https://short.icu/dhvqY2C1b?autoplay=1", Some("dhvqY2C1b")),
        (
            "https://short.ink/?v=nAyyZ2sdQz&autoplay=1",
            Some("nAyyZ2sdQz"),
        ),
        (
            "https://player.abyssplayer.com/abc_DEF-1?autoplay=1",
            Some("abc_DEF-1"),
        ),
        ("https://abyssplayer.com/5yFZ1XhZ6A", Some("5yFZ1XhZ6A")),
        // Bug seen in the wild: the slash after the host is missing.
        ("https://short.icudhvqY2C1b", Some("dhvqY2C1b")),
        (
            "https://short.ink?v=dhvqY2C1b&autoplay=1",
            Some("dhvqY2C1b"),
        ),
        ("https://short.icu/?v=dhvqY2C1b", Some("dhvqY2C1b")),
        ("https://evil.example/dhvqY2C1b", None),
        ("https://short.icu/", None),
        ("not a url", None),
    ];
    for (player, expected) in cases {
        assert_eq!(
            parse::extract_abyss_slug(player).as_deref(),
            expected,
            "player url {player}"
        );
    }
}

#[test]
fn kp_url_normalizes_missing_subdomain_and_rejects_foreign_host() {
    assert_eq!(
        parse::normalize_kp_m3u8_url("https://kkphimplayer6.com/20260129/aYTio0JA/index.m3u8")
            .expect("missing subdomain normalized"),
        "https://s6.kkphimplayer6.com/20260129/aYTio0JA/index.m3u8"
    );
    assert_eq!(
        parse::normalize_kp_m3u8_url(
            "http://s7.kkphimplayer7.com/20260129/abc/index.m3u8?autoplay=1"
        )
        .expect("s7 upgraded to https"),
        "https://s7.kkphimplayer7.com/20260129/abc/index.m3u8"
    );
    for bad in [
        "https://evil.example/20260129/abc/index.m3u8",
        "https://s6.kkphimplayer6.com.evil.example/x.m3u8",
        "https://user:pass@s6.kkphimplayer6.com/x/index.m3u8",
        "https://s6.kkphimplayer6.com:8443/x/index.m3u8",
        "https://s6.kkphimplayer6.com/20260129/abc/index.html",
        "https://evil.s6.kkphimplayer6.com/x/index.m3u8",
        "not a url",
    ] {
        let error = parse::normalize_kp_m3u8_url(bad).expect_err("must reject");
        assert_eq!(error.code, ErrorCode::ResolveFailed, "url {bad}");
    }
}

#[test]
fn kp_master_variant_resolves_relative_url_and_label() {
    let master = "#EXTM3U\n#EXT-X-STREAM-INF:PROGRAM-ID=1,BANDWIDTH=3500000,RESOLUTION=1920x1080\n3500kb/hls/index.m3u8\n";
    let master_url = "https://s6.kkphimplayer6.com/20260129/aYTio0JA/index.m3u8";
    let (variant, quality) =
        parse::parse_master_variant(master, master_url).expect("variant parsed");
    assert_eq!(
        variant,
        "https://s6.kkphimplayer6.com/20260129/aYTio0JA/3500kb/hls/index.m3u8"
    );
    assert_eq!(quality.as_deref(), Some("1080p"));
    // Foreign absolute variant URL is rejected (SSRF guard).
    let foreign =
        "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1280x720\nhttps://evil.example/x.m3u8\n";
    assert_eq!(parse::parse_master_variant(foreign, master_url), None);
    assert_eq!(parse::parse_master_variant("#EXTM3U\n", master_url), None);
}

#[test]
fn show_fixture_parses_title_poster_servers_and_entry() {
    let slug = "7-vien-ngoc-rong-htv3-long-tieng";
    let parsed = parse::parse_show_page(SHOW_HTML, slug).expect("show parsed");
    assert_eq!(
        parsed.title.as_deref(),
        Some("7 Viên Ngọc Rồng HTV3 Lồng Tiếng")
    );
    assert_eq!(
        parsed.poster.as_deref(),
        Some(
            "/wp-content/themes/sieutamphim/assets/posters/7-vien-ngoc-rong-htv3-long-tieng.webp?v=1791109116"
        )
    );
    assert_eq!(parsed.current_ep.as_deref(), Some("153"));
    assert_eq!(parsed.servers, vec!["hx".to_string(), "bg".to_string()]);
    assert_eq!(
        parsed.entry_path.as_deref(),
        Some("/xem-phim/7-vien-ngoc-rong-htv3-long-tieng/tap-1-hx-server")
    );
}

#[test]
fn episode_hx_fixture_parses_all_episodes_and_encoded_url() {
    let slug = "7-vien-ngoc-rong-htv3-long-tieng";
    let parsed = parse::parse_episode_page(EP_HX_HTML, slug).expect("episode page parsed");
    let raw = parsed.encoded_url.as_deref().expect("encodedUrl");
    let decoded = parse::decode_encoded_url(raw).expect("decoded encodedUrl");
    assert!(decoded.starts_with("/wp-content/themes/sieutamphim/embed.php?url="));
    assert_eq!(parsed.servers, vec!["hx".to_string(), "bg".to_string()]);
    assert_eq!(parsed.episodes.len(), 153);
    let eps: Vec<&str> = parsed
        .episodes
        .iter()
        .map(|card| card.ep.as_str())
        .collect();
    assert_eq!(eps.first(), Some(&"1"));
    assert_eq!(eps.last(), Some(&"153"));
    assert_eq!(parsed.episodes[0].label.as_deref(), Some("Tập 1"));
    assert_eq!(parsed.episodes[0].href_server.as_deref(), Some("hx"));
    assert_eq!(parsed.episodes[152].label.as_deref(), Some("Tập 153"));
}

#[test]
fn episode_kp_fixture_parses_eight_episodes_and_dropdown_servers() {
    let slug = "dong-toc-bridgerton-netflix-long-tieng";
    let parsed = parse::parse_episode_page(EP_KP_HTML, slug).expect("kp episode page parsed");
    assert!(parsed.encoded_url.is_some());
    assert_eq!(
        parsed.servers,
        vec![
            "hx".to_string(),
            "kp".to_string(),
            "nc".to_string(),
            "vs".to_string()
        ]
    );
    assert_eq!(parsed.episodes.len(), 8);
    let eps: Vec<&str> = parsed
        .episodes
        .iter()
        .map(|card| card.ep.as_str())
        .collect();
    assert_eq!(eps, vec!["1", "2", "3", "4", "5", "6", "7", "8"]);
    assert_eq!(parsed.episodes[0].href_server.as_deref(), Some("kp"));
}

#[test]
fn episode_parse_sorts_naturally_and_dedupes() {
    let html = r#"
        <a href="https://www.sieutamphim.tech/xem-phim/x/tap-10-hx-server" class="ep-card-item" data-ep="10" title="Tập 10">
        <a href="https://www.sieutamphim.tech/xem-phim/x/tap-2-hx-server" class="ep-card-item" data-ep="2" title="Tập 2">
        <a href="https://www.sieutamphim.tech/xem-phim/x/tap-full-hx-server" class="ep-card-item" data-ep="full" title="Full">
        <a href="https://www.sieutamphim.tech/xem-phim/x/tap-1-hx-server" class="ep-card-item" data-ep="1" title="Tập 1">
        <a href="https://www.sieutamphim.tech/xem-phim/x/tap-2-hx-server" class="ep-card-item" data-ep="2" title="Tập 2 dup">
        <a href="https://www.sieutamphim.tech/khac" class="other" data-ep="99" title="Other">
    "#;
    let parsed = parse::parse_episode_page(html, "x").expect("parsed");
    let eps: Vec<&str> = parsed
        .episodes
        .iter()
        .map(|card| card.ep.as_str())
        .collect();
    assert_eq!(eps, vec!["1", "2", "10", "full"]);
    assert_eq!(parsed.episodes[1].label.as_deref(), Some("Tập 2"));
}

#[test]
fn sitemap_fixture_parses_four_shows_with_relative_posters() {
    let shows = parse::parse_sitemap(SITEMAP_XML).expect("sitemap parsed");
    assert_eq!(shows.len(), 4);
    let first = &shows[0];
    assert_eq!(first.slug, "thuy-thu-mat-trang-htv3-long-tieng");
    assert_eq!(first.title, "Thủy Thủ Mặt Trăng HTV3 Lồng Tiếng");
    assert_eq!(first.url, "/xem-phim/thuy-thu-mat-trang-htv3-long-tieng/");
    assert_eq!(
        first.poster.as_deref(),
        Some(
            "/wp-content/themes/sieutamphim/assets/posters/thuy-thu-mat-trang-htv3-long-tieng.webp?v=1791108742"
        )
    );
    assert_eq!(first.lastmod.as_deref(), Some("2026-12-27T10:31:04+00:00"));
    assert_eq!(shows[1].slug, "beast-games-phan-3-prime-long-tieng");
    assert!(shows[0].lastmod.as_deref() >= shows[3].lastmod.as_deref());
}

#[test]
fn sitemap_handles_missing_title_image_entities_dedupe_and_bad_input() {
    let xml = r#"<?xml version="1.0"?>
    <urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">
      <url>
        <loc>https://www.sieutamphim.tech/xem-phim/old-show/</loc>
        <lastmod>2025-01-01T00:00:00+00:00</lastmod>
      </url>
      <url>
        <loc>https://www.sieutamphim.tech/xem-phim/new-show/</loc>
        <lastmod>2026-01-01T00:00:00+00:00</lastmod>
        <image:image>
          <image:loc>https://www.sieutamphim.tech/wp-content/themes/sieutamphim/assets/posters/new-show.webp?v=1&amp;x=2</image:loc>
          <image:title>Tom &amp; Jerry &lt;New&gt;</image:title>
        </image:image>
      </url>
      <url>
        <loc>https://www.sieutamphim.tech/xem-phim/new-show/</loc>
        <lastmod>2026-02-01T00:00:00+00:00</lastmod>
      </url>
      <url><loc>https://www.sieutamphim.tech/other-page/</loc><lastmod>2027-01-01T00:00:00+00:00</lastmod></url>
    </urlset>"#;
    let shows = parse::parse_sitemap(xml).expect("parsed");
    assert_eq!(shows.len(), 2);
    // Newest lastmod first; duplicate slug keeps the first occurrence's data.
    assert_eq!(shows[0].slug, "new-show");
    assert_eq!(shows[0].title, "Tom & Jerry <New>");
    assert_eq!(
        shows[0].poster.as_deref(),
        Some("/wp-content/themes/sieutamphim/assets/posters/new-show.webp?v=1&x=2")
    );
    assert_eq!(shows[1].slug, "old-show");
    assert_eq!(shows[1].title, "old-show");
    assert_eq!(shows[1].poster, None);
    let error = parse::parse_sitemap("<html>not a sitemap</html>").expect_err("must fail");
    assert_eq!(error.code, ErrorCode::ParseFailed);
}

#[test]
fn abyss_page_fixture_parses_datas_and_decrypts_media() {
    let datas = parse::parse_abyss_page(ABYSS_PAGE_HTML).expect("datas parsed");
    assert_eq!(datas.slug, "dhvqY2C1b");
    assert_eq!(datas.md5_id, 16_128_757);
    assert_eq!(datas.user_id, "709");
    assert_eq!(
        datas.title.as_deref(),
        Some("DongTocBridgerton-tvhai-org-01.mkv")
    );
    let media = parse::decrypt_abyss_media(&datas).expect("media decrypted");
    assert_eq!(media.sources.len(), 4);
    assert_eq!(
        media.sources[0],
        parse::AbyssSource {
            label: "360p".to_string(),
            res_id: 2,
            size: 177_894_321,
            codec: Some("h264".to_string()),
            status: true,
            sub: Some("wbtqi2taq32".to_string()),
        }
    );
    assert_eq!(media.sources[3].label, "1080p");
    assert_eq!(media.sources[3].res_id, 5);
    assert_eq!(media.sources[3].size, 1_198_831_499);
    assert_eq!(media.domains.len(), 4);
    assert_eq!(media.domains[0], "wbtqi2taq32.sssrr.org");
    assert_eq!(media.services.len(), 60);
}

#[test]
fn invalid_inputs_rejected_and_urls_normalized() {
    assert_eq!(parse::validate_slug("Abc_123-xyz").unwrap(), "Abc_123-xyz");
    for bad in ["", "a/b", "space slug", "a?b", "a.b"] {
        assert_eq!(
            parse::validate_slug(bad).unwrap_err().code,
            ErrorCode::InvalidInput,
            "slug {bad}"
        );
    }
    assert!(parse::validate_slug(&"a".repeat(201)).is_err());
    for bad_ep in ["", "a b", "a/b", "a.b"] {
        assert_eq!(
            parse::validate_ep(bad_ep).unwrap_err().code,
            ErrorCode::InvalidInput,
            "ep {bad_ep}"
        );
    }
    assert!(parse::validate_ep(&"1".repeat(65)).is_err());
    assert_eq!(parse::validate_ep("Full").unwrap(), "Full");

    let slug = "7-vien-ngoc-rong-htv3-long-tieng";
    assert_eq!(parse::normalize_show_slug_or_url(slug).unwrap(), slug);
    assert_eq!(
        parse::normalize_show_slug_or_url(&format!(
            "https://www.sieutamphim.tech/xem-phim/{slug}/"
        ))
        .unwrap(),
        slug
    );
    assert_eq!(
        parse::normalize_show_slug_or_url(&format!(
            "https://www.sieutamphim.pro/xem-phim/{slug}/tap-1-hx-server/"
        ))
        .unwrap(),
        slug
    );
    for bad in [
        "https://evil.example/xem-phim/abc/",
        "https://user:pass@www.sieutamphim.tech/xem-phim/abc/",
        "/khac/abc",
        "ftp://www.sieutamphim.tech/xem-phim/abc/",
    ] {
        assert_eq!(
            parse::normalize_show_slug_or_url(bad).unwrap_err().code,
            ErrorCode::InvalidInput,
            "input {bad}"
        );
    }

    assert!(parse::is_valid_server_name("hx"));
    assert!(parse::is_valid_server_name("kp"));
    assert!(!parse::is_valid_server_name("hx server"));
    assert!(!parse::is_valid_server_name(""));

    assert_eq!(parse::normalize_quality(None).unwrap(), None);
    assert_eq!(parse::normalize_quality(Some("")).unwrap(), None);
    assert_eq!(parse::normalize_quality(Some("best")).unwrap(), None);
    assert_eq!(parse::normalize_quality(Some("auto")).unwrap(), None);
    assert_eq!(
        parse::normalize_quality(Some(" 1080 ")).unwrap().as_deref(),
        Some("1080p")
    );
    assert_eq!(
        parse::normalize_quality(Some("720p")).unwrap().as_deref(),
        Some("720p")
    );
    assert_eq!(
        parse::normalize_quality(Some("360")).unwrap().as_deref(),
        Some("360p")
    );
    assert_eq!(
        parse::normalize_quality(Some("4k")).unwrap_err().code,
        ErrorCode::InvalidInput
    );
}

#[test]
fn strip_host_to_path_keeps_only_relative_site_paths() {
    assert_eq!(
        parse::strip_host_to_path(
            "https://www.sieutamphim.tech/wp-content/themes/sieutamphim/a.webp?v=1"
        )
        .as_deref(),
        Some("/wp-content/themes/sieutamphim/a.webp?v=1")
    );
    assert_eq!(
        parse::strip_host_to_path("/wp-content/a.webp?v=1").as_deref(),
        Some("/wp-content/a.webp?v=1")
    );
    assert_eq!(parse::strip_host_to_path("//evil.example/a"), None);
    assert_eq!(parse::strip_host_to_path("javascript:alert(1)"), None);
    assert_eq!(parse::strip_host_to_path("https://user:pass@host/a"), None);
}

#[test]
fn embed_payload_prefers_data_payload_and_accepts_meta_fallback() {
    let meta_only = format!(
        r#"<html><head><meta name="player-payload" content="{}"></head><body></body></html>"#,
        b64_rot13("https://short.icu/metaOnlySlug?autoplay=1")
    );
    assert_eq!(
        parse::extract_player_url_from_embed(&meta_only).unwrap(),
        "https://short.icu/metaOnlySlug?autoplay=1"
    );
    let both = format!(
        r#"<html><head><meta name="player-payload" content="{}"></head>
        <body><div id="playertv" data-payload="{}"></div></body></html>"#,
        b64_rot13("https://short.icu/metaOnlySlug?autoplay=1"),
        b64_rot13("https://short.icu/dataWinsSlug?autoplay=1")
    );
    assert_eq!(
        parse::extract_player_url_from_embed(&both).unwrap(),
        "https://short.icu/dataWinsSlug?autoplay=1"
    );
    let error = parse::extract_player_url_from_embed("<html>nothing</html>").unwrap_err();
    assert_eq!(error.code, ErrorCode::ResolveFailed);
    let error =
        parse::extract_player_url_from_embed(r#"<div data-payload="!!!"></div>"#).unwrap_err();
    assert_eq!(error.code, ErrorCode::ResolveFailed);
}

#[test]
fn resolve_embed_url_allows_only_base_host() {
    let base = "https://www.sieutamphim.tech";
    assert_eq!(
        parse::resolve_embed_url(base, "/wp-content/themes/sieutamphim/embed.php?url=abc").unwrap(),
        "https://www.sieutamphim.tech/wp-content/themes/sieutamphim/embed.php?url=abc"
    );
    assert_eq!(
        parse::resolve_embed_url(
            base,
            "https://www.sieutamphim.tech/wp-content/themes/sieutamphim/embed.php?url=abc"
        )
        .unwrap(),
        "https://www.sieutamphim.tech/wp-content/themes/sieutamphim/embed.php?url=abc"
    );
    for bad in [
        "https://evil.example/embed.php?url=abc",
        "//evil.example/embed.php",
        "javascript:alert(1)",
        "",
    ] {
        assert_eq!(
            parse::resolve_embed_url(base, bad).unwrap_err().code,
            ErrorCode::ResolveFailed,
            "embed {bad}"
        );
    }
}

#[test]
fn live_search_fixture_parses_results() {
    let results = parse::parse_live_search(SEARCH_JSON).expect("search parsed");
    assert_eq!(results.len(), 12);
    assert_eq!(results[0].slug, "tham-tu-lung-danh-conan-vietsub-phu-de");
    assert_eq!(results[0].title, "Thám Tử Lừng Danh Conan [VietSub] Phụ Đề");
    assert_eq!(
        results[0].url,
        "/xem-phim/tham-tu-lung-danh-conan-vietsub-phu-de/"
    );
    assert_eq!(
        results[0].thumb.as_deref(),
        Some(
            "/wp-content/themes/sieutamphim/assets/posters/tham-tu-lung-danh-conan-vietsub-phu-de.webp?v=1794417039"
        )
    );
}

#[test]
fn gzip_sitemap_body_decodes_and_rejects_unknown_encoding_and_oversize() {
    let compressed = gzip_bytes(SITEMAP_XML.as_bytes());
    let decoded = parse::decode_sitemap_body(&compressed, Some("gzip"), 64 * 1024 * 1024)
        .expect("gzip decoded");
    assert_eq!(decoded, SITEMAP_XML.as_bytes());
    let identity = parse::decode_sitemap_body(SITEMAP_XML.as_bytes(), None, 64 * 1024 * 1024)
        .expect("identity decoded");
    assert_eq!(identity, SITEMAP_XML.as_bytes());
    let error = parse::decode_sitemap_body(&compressed, Some("zstd"), 64 * 1024 * 1024)
        .expect_err("zstd unsupported");
    assert_eq!(error.code, ErrorCode::ListFailed);
    let error = parse::decode_sitemap_body(&compressed, Some("gzip"), 16).expect_err("capped");
    assert_eq!(error.code, ErrorCode::ListFailed);
    let error =
        parse::decode_sitemap_body(b"not gzip at all", Some("gzip"), 1024).expect_err("bad gzip");
    assert_eq!(error.code, ErrorCode::ListFailed);
}

// ---------------------------------------------------------------------------
// Transport test doubles + HTTP response helpers
// ---------------------------------------------------------------------------

const TEST_NO_DELAY: RetryPolicy = RetryPolicy::NO_DELAY;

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

    fn urls(&self) -> Vec<String> {
        self.requests()
            .into_iter()
            .map(|request| request.url)
            .collect()
    }
}

impl StpTransport for ScriptedTransport {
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

struct RoutingTransport {
    router: Box<dyn Fn(&HttpRequest) -> Result<HttpResponse, TransportError> + Send + Sync>,
    requests: Mutex<Vec<HttpRequest>>,
}

impl RoutingTransport {
    fn new(
        router: impl Fn(&HttpRequest) -> Result<HttpResponse, TransportError> + Send + Sync + 'static,
    ) -> Self {
        Self {
            router: Box::new(router),
            requests: Mutex::new(Vec::new()),
        }
    }

    fn urls(&self) -> Vec<String> {
        self.requests
            .lock()
            .expect("requests lock")
            .iter()
            .map(|request| request.url.clone())
            .collect()
    }
}

impl StpTransport for RoutingTransport {
    fn send(
        &self,
        req: HttpRequest,
    ) -> Pin<Box<dyn Future<Output = Result<HttpResponse, TransportError>> + Send + '_>> {
        self.requests
            .lock()
            .expect("requests lock")
            .push(req.clone());
        let result = (self.router)(&req);
        Box::pin(async move { result })
    }
}

fn resp(status: u16, body: impl Into<Vec<u8>>) -> Result<HttpResponse, TransportError> {
    Ok(HttpResponse {
        status,
        body: body.into(),
        headers: Vec::new(),
        final_url: None,
    })
}

fn resp_with_headers(
    status: u16,
    body: impl Into<Vec<u8>>,
    headers: Vec<(&str, &str)>,
) -> Result<HttpResponse, TransportError> {
    Ok(HttpResponse {
        status,
        body: body.into(),
        headers: headers
            .into_iter()
            .map(|(name, value)| (name.to_string(), value.to_string()))
            .collect(),
        final_url: None,
    })
}

fn resp_html(body: &str) -> Result<HttpResponse, TransportError> {
    resp_with_headers(
        200,
        body.as_bytes().to_vec(),
        vec![("content-type", "text/html; charset=utf-8")],
    )
}

fn transport_err(kind: TransportErrorKind, detail: &str) -> Result<HttpResponse, TransportError> {
    Err(TransportError::new(kind, detail))
}

// ---------------------------------------------------------------------------
// Base URL + client tests (checkpoint C)
// ---------------------------------------------------------------------------

#[test]
fn base_override_normalizes_scheme_host_and_rejects_bad_inputs() {
    assert_eq!(
        base_url::normalize_base_override("HTTPS://WWW.SieutamPhim.Tech/some/path?x=1#frag")
            .expect("normalized"),
        "https://www.sieutamphim.tech"
    );
    assert_eq!(
        base_url::normalize_base_override(" http://127.0.0.1:8080/ ").expect("normalized local"),
        "http://127.0.0.1:8080"
    );
    for bad in [
        "",
        "not a url",
        "ftp://www.sieutamphim.tech",
        "https://user:pass@www.sieutamphim.tech",
        "javascript:alert(1)",
    ] {
        let error = base_url::normalize_base_override(bad).expect_err("must reject");
        assert_eq!(error.code, ErrorCode::InvalidInput, "base {bad}");
    }
}

#[test]
fn signature_detection_requires_theme_or_live_search_markers() {
    assert!(base_url::is_stp_signature(SHOW_HTML));
    assert!(base_url::is_stp_signature(
        "<html><link href='/wp-content/themes/sieutamphim/a.css'></html>"
    ));
    assert!(base_url::is_stp_signature(
        "<script>action: stp_live_search</script>"
    ));
    assert!(!base_url::is_stp_signature(
        "<html><title>sieutamphim.net copycat</title><body>hello</body></html>"
    ));
    assert!(!base_url::is_stp_signature(""));
}

#[test]
fn portal_candidates_parse_active_proxy_urls_allowed_list_and_links() {
    let candidates = base_url::parse_portal_candidates(PORTAL_HTML);
    assert_eq!(
        candidates,
        vec![
            "https://www.sieutamphim.pro".to_string(),
            "https://www.sieutamphim.tech".to_string(),
            "https://sieutamphim.site".to_string(),
            "https://play.sieutamphim.top".to_string(),
            "https://bin.sieutamphim.fun".to_string(),
        ]
    );
    let other = "<html>var ACTIVE_PROXY_URLS = ['ftp://x', 'https://evil.example/', 'https://www1.sieutamphim.tech/'];</html>";
    assert_eq!(
        base_url::parse_portal_candidates(other),
        vec!["https://www1.sieutamphim.tech".to_string()]
    );
}

#[test]
fn base_cache_respects_ttl_clear_and_store() {
    let cache = BaseUrlCache::new();
    let now = Instant::now();
    assert_eq!(cache.get(now), None);
    cache.store_at("https://www.sieutamphim.tech", now);
    assert_eq!(
        cache.get(now).as_deref(),
        Some("https://www.sieutamphim.tech")
    );
    assert_eq!(
        cache.get(now + Duration::from_secs(60)).as_deref(),
        Some("https://www.sieutamphim.tech")
    );
    assert_eq!(
        cache.get(now + BASE_CACHE_TTL + Duration::from_secs(1)),
        None
    );
    cache.clear();
    assert_eq!(cache.get(now), None);
}

#[tokio::test]
async fn base_resolution_uses_override_and_cache_before_network() {
    let transport = ScriptedTransport::new(Vec::new());
    let cache = BaseUrlCache::new();
    let now = Instant::now();
    cache.store_at("https://www.sieutamphim.cloud", now);
    let resolved = base_url::resolve_base_url_with(
        &transport,
        TEST_NO_DELAY,
        Some("http://127.0.0.1:9999/x"),
        &cache,
    )
    .await
    .expect("override wins");
    assert_eq!(resolved, "http://127.0.0.1:9999");
    assert!(transport.requests().is_empty());

    let resolved = base_url::resolve_base_url_with(&transport, TEST_NO_DELAY, None, &cache)
        .await
        .expect("cache hit");
    assert_eq!(resolved, "https://www.sieutamphim.cloud");
    assert!(transport.requests().is_empty());
}

#[tokio::test]
async fn base_discovery_tries_live_seeds_before_portals() {
    let transport = RoutingTransport::new(|req| match req.url.as_str() {
        "https://www.sieutamphim.tech" => resp_html(SHOW_HTML),
        other => transport_err(TransportErrorKind::Connect, &format!("unexpected {other}")),
    });
    let cache = BaseUrlCache::new();
    let resolved = base_url::resolve_base_url_with(&transport, TEST_NO_DELAY, None, &cache)
        .await
        .expect("seed discovered");
    assert_eq!(resolved, "https://www.sieutamphim.tech");
    assert_eq!(transport.urls(), vec!["https://www.sieutamphim.tech"]);
    assert_eq!(
        cache.get(Instant::now()).as_deref(),
        Some("https://www.sieutamphim.tech")
    );
}

#[tokio::test]
async fn base_discovery_parses_portal_verifies_signature_and_caches() {
    let transport = RoutingTransport::new(|req| match req.url.as_str() {
        "https://www.sieutamphim.tech"
        | "https://www.sieutamphim.cloud"
        | "https://www.sieutamphim.art"
        | "https://www.sieutamphim.site"
        | "https://sieutamphim.site"
        | "https://play.sieutamphim.top" => resp(403, "blocked"),
        "https://www.sieutamphim.pro/" => resp_html(PORTAL_HTML),
        "https://www.sieutamphim.site/" => resp(404, "missing"),
        "https://www.sieutamphim.pro" => resp_html("<html>fake portal mirror page</html>"),
        "https://bin.sieutamphim.fun" => resp_html(SHOW_HTML),
        other => transport_err(TransportErrorKind::Connect, &format!("unexpected {other}")),
    });
    let cache = BaseUrlCache::new();
    let resolved = base_url::resolve_base_url_with(&transport, TEST_NO_DELAY, None, &cache)
        .await
        .expect("discovered");
    assert_eq!(resolved, "https://bin.sieutamphim.fun");
    assert_eq!(
        transport.urls(),
        vec![
            "https://www.sieutamphim.tech",
            "https://www.sieutamphim.cloud",
            "https://www.sieutamphim.art",
            "https://www.sieutamphim.site",
            "https://www.sieutamphim.pro/",
            "https://www.sieutamphim.site/",
            "https://www.sieutamphim.pro",
            "https://sieutamphim.site",
            "https://play.sieutamphim.top",
            "https://bin.sieutamphim.fun",
        ]
    );
    assert_eq!(
        cache.get(Instant::now()).as_deref(),
        Some("https://bin.sieutamphim.fun")
    );
}

#[tokio::test]
async fn base_discovery_rejects_fake_domains_and_fails_cleanly() {
    let transport = RoutingTransport::new(|req| {
        if req.url.contains("sieutamphim.net") {
            resp_html("<html><title>Copycat</title></html>")
        } else {
            resp(403, "blocked")
        }
    });
    let cache = BaseUrlCache::new();
    let error = base_url::resolve_base_url_with(&transport, TEST_NO_DELAY, None, &cache)
        .await
        .expect_err("no verified mirror");
    assert_eq!(error.code, ErrorCode::BaseUrlUnavailable);
    assert_eq!(error.stage, "base_url");
    assert!(cache.get(Instant::now()).is_none());
    // 2 portals + 4 seeds (.tech/.cloud/.art/.site), each fetched once.
    assert_eq!(transport.urls().len(), 6);
    assert!(transport
        .urls()
        .iter()
        .any(|url| url.contains("www.sieutamphim.tech")));
    assert!(!transport
        .urls()
        .iter()
        .any(|url| url.contains("sieutamphim.net")));
}

#[tokio::test]
async fn send_with_retry_retries_transient_get_status_and_errors_at_most_twice() {
    let transport = ScriptedTransport::new(vec![
        resp(503, "busy"),
        transport_err(TransportErrorKind::Timeout, "timed out"),
        resp_html("ok"),
    ]);
    let request = HttpRequest::get("https://www.sieutamphim.tech/x?token=secret");
    let response = send_with_retry(&transport, &request, TEST_NO_DELAY)
        .await
        .expect("third attempt ok");
    assert_eq!(response.status, 200);
    assert_eq!(transport.requests().len(), 3);

    let transport = ScriptedTransport::new(vec![
        resp(429, "slow down"),
        resp(500, "err"),
        resp(502, "bad gateway"),
    ]);
    let response = send_with_retry(&transport, &request, TEST_NO_DELAY)
        .await
        .expect("status response");
    assert_eq!(response.status, 502);
    assert_eq!(transport.requests().len(), 3);

    let transport = ScriptedTransport::new(vec![
        transport_err(TransportErrorKind::Connect, "refused"),
        transport_err(TransportErrorKind::Connect, "refused"),
        transport_err(TransportErrorKind::Connect, "refused"),
    ]);
    let error = send_with_retry(&transport, &request, TEST_NO_DELAY)
        .await
        .expect_err("gives up after 3 attempts");
    assert_eq!(error.kind, TransportErrorKind::Connect);
    assert_eq!(transport.requests().len(), 3);
}

#[tokio::test]
async fn send_with_retry_does_not_retry_4xx() {
    for status in [400u16, 403, 404, 416] {
        let transport = ScriptedTransport::new(vec![resp(status, "nope")]);
        let request = HttpRequest::get("https://www.sieutamphim.tech/x");
        let response = send_with_retry(&transport, &request, TEST_NO_DELAY)
            .await
            .expect("response");
        assert_eq!(response.status, status);
        assert_eq!(transport.requests().len(), 1, "status {status}");
    }
}

#[test]
fn short_url_returns_alias_or_redacted_url_and_chunk_url_builder() {
    assert_eq!(
        client::short_url("https://www.sieutamphim.tech/xem-phim/a?token=secret&x=1"),
        "video-source-2"
    );
    let long = format!("https://host/{}", "a".repeat(200));
    assert_eq!(client::short_url(&long), "<redacted-url>");
    assert_eq!(
        crypto::sora_chunk_url("dxqmwq9y0.sssrr.org", 100, "tok"),
        "https://dxqmwq9y0.sssrr.org/sora/100/tok"
    );
}

fn extract_quoted_after<'a>(html: &'a str, marker: &str) -> &'a str {
    let start = html.find(marker).expect("marker") + marker.len();
    let rest = &html[start..];
    let eq = rest.find('=').expect("equals");
    let rest = &rest[eq + 1..];
    let quote = rest.find('"').expect("open quote");
    let rest = &rest[quote + 1..];
    let end = rest.find('"').expect("close quote");
    &rest[..end]
}

// ---------------------------------------------------------------------------
// Resolve / fetch_show / list_shows tests (checkpoint D)
// ---------------------------------------------------------------------------

const TEST_BASE: &str = "https://www.sieutamphim.tech";
const DRAGON_SLUG: &str = "7-vien-ngoc-rong-htv3-long-tieng";
const BRIDGERTON_SLUG: &str = "dong-toc-bridgerton-netflix-long-tieng";
const KP_MASTER_URL: &str = "https://s6.kkphimplayer6.com/20260129/aYTio0JA/index.m3u8";
const KP_VARIANT_URL: &str = "https://s6.kkphimplayer6.com/20260129/aYTio0JA/3500kb/hls/index.m3u8";
const KP_MASTER_TEXT: &str = "#EXTM3U\n#EXT-X-STREAM-INF:PROGRAM-ID=1,BANDWIDTH=3500000,RESOLUTION=1920x1080\n3500kb/hls/index.m3u8\n";

fn fresh_cache_with(base: &str) -> BaseUrlCache {
    let cache = BaseUrlCache::new();
    cache.store_at(base, Instant::now());
    cache
}

#[tokio::test]
async fn resolve_hx_mock_full_flow_returns_metadata_tokens_and_services() {
    let transport = ScriptedTransport::new(vec![
        resp_html(EP_HX_HTML),
        resp_html(EMBED_HX_HTML),
        resp_html(ABYSS_PAGE_HTML),
    ]);
    let cache = BaseUrlCache::new();
    let result = resolve::resolve_stream_with(
        &transport,
        TEST_NO_DELAY,
        &cache,
        DRAGON_SLUG,
        "1",
        Some("hx"),
        Some("1080"),
        Some(TEST_BASE),
    )
    .await
    .expect("hx resolved");

    assert_eq!(result.engine, "hx");
    assert_eq!(result.server, "hx");
    assert_eq!(result.quality.as_deref(), Some("1080p"));
    assert_eq!(result.label.as_deref(), Some("1080p"));
    assert_eq!(result.size, Some(1_198_831_499));
    assert_eq!(result.md5_id, Some(16_128_757));
    assert_eq!(result.res_id, Some(5));
    assert_eq!(result.abyss_slug.as_deref(), Some("dhvqY2C1b"));
    assert_eq!(result.chunk_size, Some(crypto::CHUNK_SIZE));
    assert_eq!(result.services.len(), 60);
    assert_eq!(result.services[0], "dxqmwq9y0.sssrr.org");
    assert_eq!(
        result.title.as_deref(),
        Some("DongTocBridgerton-tvhai-org-01.mkv")
    );
    assert_eq!(
        result.headers.get("Referer").map(String::as_str),
        Some("https://abysscdn.com/")
    );
    assert_eq!(result.m3u8_url, None);
    assert_eq!(result.variant_url, None);

    // Token + URL derived from the result match the captured PoC vector.
    let token = crypto::chunk_token(
        result.md5_id.unwrap(),
        result.res_id.unwrap(),
        result.size.unwrap(),
        result.chunk_size.unwrap(),
        0,
    );
    assert_eq!(
        token,
        "UWdxV01WazB2dVZNdWVleVlEU3BhWnplUzh4U0tiaU81Vm1PeXAwR3h5K1pHSk9wRkE"
    );

    let requests = transport.requests();
    assert_eq!(requests.len(), 3);
    assert_eq!(
        requests[0].url,
        format!("{TEST_BASE}/xem-phim/{DRAGON_SLUG}/tap-1-hx-server/")
    );
    let parsed_ep = parse::parse_episode_page(EP_HX_HTML, DRAGON_SLUG).expect("ep fixture");
    let embed_path =
        parse::decode_encoded_url(parsed_ep.encoded_url.as_deref().unwrap()).expect("embed path");
    assert_eq!(requests[1].url, format!("{TEST_BASE}{embed_path}"));
    assert_eq!(
        requests[1].header_value("Referer"),
        Some(format!("{TEST_BASE}/xem-phim/{DRAGON_SLUG}/tap-1-hx-server/").as_str())
    );
    assert_eq!(requests[2].url, "https://abysscdn.com/?v=QyU88rL3Q");
    assert_eq!(
        requests[2].header_value("Referer"),
        Some("https://abysscdn.com/")
    );
}

#[tokio::test]
async fn resolve_hx_quality_picks_smallest_matching_label_and_best_prefers_1080() {
    for (quality, expected_label, expected_size, expected_res_id) in [
        (None, "1080p", 1_198_831_499u64, 5u64),
        (Some("best"), "1080p", 1_198_831_499, 5),
        (Some("1080"), "1080p", 1_198_831_499, 5),
        (Some("720"), "720p", 618_135_552, 4),
        (Some("720p"), "720p", 618_135_552, 4),
        (Some("360p"), "360p", 177_894_321, 2),
    ] {
        let transport = ScriptedTransport::new(vec![
            resp_html(EP_HX_HTML),
            resp_html(EMBED_HX_HTML),
            resp_html(ABYSS_PAGE_HTML),
        ]);
        let cache = BaseUrlCache::new();
        let result = resolve::resolve_stream_with(
            &transport,
            TEST_NO_DELAY,
            &cache,
            DRAGON_SLUG,
            "1",
            None,
            quality,
            Some(TEST_BASE),
        )
        .await
        .expect("resolved");
        assert_eq!(
            result.quality.as_deref(),
            Some(expected_label),
            "q={quality:?}"
        );
        assert_eq!(result.size, Some(expected_size), "q={quality:?}");
        assert_eq!(result.res_id, Some(expected_res_id), "q={quality:?}");
    }
}

#[test]
fn select_source_handles_status_fallback_and_unavailable_quality() {
    let media = parse::MediaInfo {
        sources: vec![
            parse::AbyssSource {
                label: "360p".to_string(),
                res_id: 2,
                size: 100,
                codec: None,
                status: true,
                sub: None,
            },
            parse::AbyssSource {
                label: "720p".to_string(),
                res_id: 4,
                size: 300,
                codec: None,
                status: true,
                sub: None,
            },
            parse::AbyssSource {
                label: "720p".to_string(),
                res_id: 4,
                size: 200,
                codec: None,
                status: true,
                sub: None,
            },
            parse::AbyssSource {
                label: "1080p".to_string(),
                res_id: 5,
                size: 999,
                codec: None,
                status: false,
                sub: None,
            },
        ],
        domains: Vec::new(),
        services: Vec::new(),
    };
    assert_eq!(resolve::select_source(&media, None).unwrap().label, "720p");
    assert_eq!(resolve::select_source(&media, None).unwrap().size, 200);
    assert_eq!(
        resolve::select_source(&media, Some("1080p")).unwrap().label,
        "720p",
        "1080p disabled -> falls back to next highest"
    );
    assert_eq!(
        resolve::select_source(&media, Some("360p")).unwrap().res_id,
        2
    );
    let empty = parse::MediaInfo {
        sources: Vec::new(),
        domains: Vec::new(),
        services: Vec::new(),
    };
    let error = resolve::select_source(&empty, None).unwrap_err();
    assert_eq!(error.code, ErrorCode::QualityUnavailable);
}

#[tokio::test]
async fn resolve_rejects_unknown_quality_before_network() {
    let transport = ScriptedTransport::new(Vec::new());
    let cache = BaseUrlCache::new();
    let error = resolve::resolve_stream_with(
        &transport,
        TEST_NO_DELAY,
        &cache,
        DRAGON_SLUG,
        "1",
        None,
        Some("4k"),
        Some(TEST_BASE),
    )
    .await
    .expect_err("4k unsupported");
    assert_eq!(error.code, ErrorCode::InvalidInput);
    assert!(transport.requests().is_empty());
}

#[tokio::test]
async fn resolve_hx_failure_falls_back_to_kp_and_returns_variant() {
    let transport = ScriptedTransport::new(vec![
        resp(404, "no hx"),
        resp_html(EP_KP_HTML),
        resp_html(EMBED_KP_HTML),
        resp(200, KP_MASTER_TEXT),
    ]);
    let cache = BaseUrlCache::new();
    let result = resolve::resolve_stream_with(
        &transport,
        TEST_NO_DELAY,
        &cache,
        BRIDGERTON_SLUG,
        "1",
        Some("hx"),
        None,
        Some(TEST_BASE),
    )
    .await
    .expect("kp fallback");

    assert_eq!(result.engine, "kp");
    assert_eq!(result.server, "kp");
    assert_eq!(result.quality.as_deref(), Some("1080p"));
    assert_eq!(result.label.as_deref(), Some("1080p"));
    assert_eq!(result.m3u8_url.as_deref(), Some(KP_MASTER_URL));
    assert_eq!(result.variant_url.as_deref(), Some(KP_VARIANT_URL));
    assert!(result.headers.is_empty());
    assert_eq!(result.size, None);
    assert_eq!(result.services.len(), 0);

    let requests = transport.requests();
    assert_eq!(requests.len(), 4);
    assert_eq!(
        requests[0].url,
        format!("{TEST_BASE}/xem-phim/{BRIDGERTON_SLUG}/tap-1-hx-server/")
    );
    assert_eq!(
        requests[1].url,
        format!("{TEST_BASE}/xem-phim/{BRIDGERTON_SLUG}/tap-1-kp-server/")
    );
    assert!(requests[2].url.starts_with(&format!(
        "{TEST_BASE}/wp-content/themes/sieutamphim/embed.php?url="
    )));
    assert_eq!(
        requests[2].header_value("Referer"),
        Some(format!("{TEST_BASE}/xem-phim/{BRIDGERTON_SLUG}/tap-1-kp-server/").as_str())
    );
    assert_eq!(requests[3].url, KP_MASTER_URL);
}

#[tokio::test]
async fn resolve_requested_kp_skips_hx_and_master_failure_still_returns_master() {
    let transport = ScriptedTransport::new(vec![
        resp_html(EP_KP_HTML),
        resp_html(EMBED_KP_HTML),
        resp(404, "master missing"),
    ]);
    let cache = BaseUrlCache::new();
    let result = resolve::resolve_stream_with(
        &transport,
        TEST_NO_DELAY,
        &cache,
        BRIDGERTON_SLUG,
        "1",
        Some("kp"),
        None,
        Some(TEST_BASE),
    )
    .await
    .expect("kp result without variant");
    assert_eq!(result.engine, "kp");
    assert_eq!(result.m3u8_url.as_deref(), Some(KP_MASTER_URL));
    assert_eq!(result.variant_url, None);
    assert_eq!(result.quality, None);
    let urls = transport.urls();
    assert_eq!(urls.len(), 3);
    assert_eq!(
        urls[0],
        format!("{TEST_BASE}/xem-phim/{BRIDGERTON_SLUG}/tap-1-kp-server/")
    );
    assert_eq!(urls[2], KP_MASTER_URL);
}

#[tokio::test]
async fn resolve_both_servers_failing_returns_server_unavailable() {
    let transport = ScriptedTransport::new(vec![resp(404, "no hx"), resp(404, "no kp")]);
    let cache = BaseUrlCache::new();
    let error = resolve::resolve_stream_with(
        &transport,
        TEST_NO_DELAY,
        &cache,
        DRAGON_SLUG,
        "1",
        None,
        None,
        Some(TEST_BASE),
    )
    .await
    .expect_err("both fail");
    assert_eq!(error.code, ErrorCode::ServerUnavailable);
    assert_eq!(error.stage, "resolve");
    assert!(error.detail.contains("hx failed"));
    assert!(error.detail.contains("kp failed"));
    assert_eq!(transport.requests().len(), 2);
}

#[tokio::test]
async fn resolve_rejects_invalid_server_and_slug() {
    let transport = ScriptedTransport::new(Vec::new());
    let cache = BaseUrlCache::new();
    let error = resolve::resolve_stream_with(
        &transport,
        TEST_NO_DELAY,
        &cache,
        DRAGON_SLUG,
        "1",
        Some("bg"),
        None,
        Some(TEST_BASE),
    )
    .await
    .expect_err("bg unsupported");
    assert_eq!(error.code, ErrorCode::InvalidInput);
    assert_eq!(error.stage, "server");
    let error = resolve::resolve_stream_with(
        &transport,
        TEST_NO_DELAY,
        &cache,
        "bad slug",
        "1",
        None,
        None,
        Some(TEST_BASE),
    )
    .await
    .expect_err("bad slug");
    assert_eq!(error.code, ErrorCode::InvalidInput);
    assert!(transport.requests().is_empty());
}

#[tokio::test]
async fn fetch_show_mock_returns_detail_with_all_episodes_and_servers() {
    let transport = ScriptedTransport::new(vec![resp_html(SHOW_HTML), resp_html(EP_HX_HTML)]);
    let cache = BaseUrlCache::new();
    let detail = resolve::fetch_show_with(
        &transport,
        TEST_NO_DELAY,
        &cache,
        &format!("{TEST_BASE}/xem-phim/{DRAGON_SLUG}/"),
        Some(TEST_BASE),
    )
    .await
    .expect("show detail");
    assert_eq!(detail.slug, DRAGON_SLUG);
    assert_eq!(detail.title, "7 Viên Ngọc Rồng HTV3 Lồng Tiếng");
    assert_eq!(
        detail.url.as_deref(),
        Some(format!("/xem-phim/{DRAGON_SLUG}/").as_str())
    );
    assert_eq!(
        detail.poster.as_deref(),
        Some(
            format!(
                "/wp-content/themes/sieutamphim/assets/posters/{DRAGON_SLUG}.webp?v=1791109116"
            )
            .as_str()
        )
    );
    assert_eq!(detail.current_ep.as_deref(), Some("153"));
    assert_eq!(detail.servers, vec!["hx".to_string(), "bg".to_string()]);
    assert_eq!(detail.episodes.len(), 153);
    assert_eq!(detail.episodes[0].ep, "1");
    assert_eq!(detail.episodes[0].label.as_deref(), Some("Tập 1"));
    assert_eq!(
        detail.episodes[0].servers,
        vec!["hx".to_string(), "bg".to_string()]
    );
    assert!(detail.episodes[0].has_hx);
    assert!(!detail.episodes[0].has_kp);
    assert_eq!(detail.episodes[152].ep, "153");

    let urls = transport.urls();
    assert_eq!(
        urls,
        vec![
            format!("{TEST_BASE}/xem-phim/{DRAGON_SLUG}/"),
            format!("{TEST_BASE}/xem-phim/{DRAGON_SLUG}/tap-1-hx-server"),
        ]
    );
}

#[tokio::test]
async fn fetch_show_without_episodes_returns_empty_ok_and_does_not_fetch_episode_page() {
    let html = r#"<html><head>
        <meta property="og:title" content="Xem Phim Phim Lẻ Mới Nhất">
        <meta property="og:image" content="https://www.sieutamphim.tech/wp-content/themes/sieutamphim/assets/posters/phim-le.webp?v=1">
        </head><body><p>no episodes</p></body></html>"#;
    let transport = ScriptedTransport::new(vec![resp_html(html)]);
    let cache = BaseUrlCache::new();
    let detail = resolve::fetch_show_with(
        &transport,
        TEST_NO_DELAY,
        &cache,
        "phim-le",
        Some(TEST_BASE),
    )
    .await
    .expect("empty show");
    assert_eq!(detail.slug, "phim-le");
    assert_eq!(detail.title, "Phim Lẻ");
    assert!(detail.episodes.is_empty());
    assert!(detail.servers.is_empty());
    assert_eq!(detail.current_ep, None);
    assert_eq!(
        detail.poster.as_deref(),
        Some("/wp-content/themes/sieutamphim/assets/posters/phim-le.webp?v=1")
    );
    assert_eq!(transport.urls().len(), 1);
}

#[tokio::test]
async fn fetch_show_maps_show_and_episode_http_errors() {
    let transport = ScriptedTransport::new(vec![resp(404, "missing")]);
    let cache = BaseUrlCache::new();
    let error = resolve::fetch_show_with(
        &transport,
        TEST_NO_DELAY,
        &cache,
        DRAGON_SLUG,
        Some(TEST_BASE),
    )
    .await
    .expect_err("show 404");
    assert_eq!(error.code, ErrorCode::ShowFetchFailed);
    assert!(error.detail.contains("404"));
    assert_eq!(transport.requests().len(), 1, "404 must not be retried");

    // 500 on the show page is retried twice by the client (3 attempts total).
    let transport = ScriptedTransport::new(vec![
        resp(500, "boom"),
        resp(500, "boom"),
        resp(500, "boom"),
    ]);
    let cache = BaseUrlCache::new();
    let error = resolve::fetch_show_with(
        &transport,
        TEST_NO_DELAY,
        &cache,
        DRAGON_SLUG,
        Some(TEST_BASE),
    )
    .await
    .expect_err("show 500");
    assert_eq!(error.code, ErrorCode::ShowFetchFailed);
    assert_eq!(transport.requests().len(), 3);
}

#[tokio::test]
async fn fetch_show_maps_episode_page_failure() {
    let transport =
        ScriptedTransport::new(vec![resp_html(SHOW_HTML), resp(404, "missing ep page")]);
    let cache = BaseUrlCache::new();
    let error = resolve::fetch_show_with(
        &transport,
        TEST_NO_DELAY,
        &cache,
        DRAGON_SLUG,
        Some(TEST_BASE),
    )
    .await
    .expect_err("episode 404");
    assert_eq!(error.code, ErrorCode::ShowFetchFailed);
    assert_eq!(error.stage, "episode");
    assert!(error.detail.contains("404"));
}

#[tokio::test]
async fn fetch_show_rediscoveres_base_after_403_and_retries_once() {
    let old_base = "https://www.sieutamphim.art";
    let cache = fresh_cache_with(old_base);
    let transport = RoutingTransport::new(move |req| {
        let url = req.url.as_str();
        if url.starts_with("https://www.sieutamphim.pro/")
            || url.starts_with("https://www.sieutamphim.site/")
            || url == "https://www.sieutamphim.cloud"
            || url == "https://www.sieutamphim.art"
            || url == "https://www.sieutamphim.site"
        {
            return resp(404, "down");
        }
        if url == "https://www.sieutamphim.tech" {
            return resp_html(SHOW_HTML);
        }
        if url == format!("{TEST_BASE}/xem-phim/{DRAGON_SLUG}/") {
            return resp_html(SHOW_HTML);
        }
        if url == format!("{TEST_BASE}/xem-phim/{DRAGON_SLUG}/tap-1-hx-server") {
            return resp_html(EP_HX_HTML);
        }
        if url.starts_with(old_base) {
            return resp(403, "cloudflare blocked");
        }
        transport_err(TransportErrorKind::Connect, &format!("unexpected {url}"))
    });
    let detail = resolve::fetch_show_with(&transport, TEST_NO_DELAY, &cache, DRAGON_SLUG, None)
        .await
        .expect("recovered");
    assert_eq!(detail.episodes.len(), 153);
    assert_eq!(cache.get(Instant::now()).as_deref(), Some(TEST_BASE));
    let urls = transport.urls();
    assert_eq!(urls[0], format!("{old_base}/xem-phim/{DRAGON_SLUG}/"));
    assert!(urls.contains(&"https://www.sieutamphim.tech".to_string()));
    assert!(urls.contains(&format!("{TEST_BASE}/xem-phim/{DRAGON_SLUG}/")));
    // First request to old base (403) + seed discovery + retry + episode.
    assert_eq!(urls.len(), 4, "urls: {urls:?}");
}

#[tokio::test]
async fn list_shows_mock_decodes_gzip_and_requests_sitemap() {
    let compressed = gzip_bytes(SITEMAP_XML.as_bytes());
    let transport = ScriptedTransport::new(vec![resp_with_headers(
        200,
        compressed,
        vec![
            ("content-type", "application/xml; charset=utf-8"),
            ("content-encoding", "gzip"),
        ],
    )]);
    let cache = BaseUrlCache::new();
    let shows = resolve::list_shows_with(&transport, TEST_NO_DELAY, &cache, Some(TEST_BASE))
        .await
        .expect("sitemap list");
    assert_eq!(shows.len(), 4);
    assert_eq!(shows[0].slug, "thuy-thu-mat-trang-htv3-long-tieng");
    let requests = transport.requests();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].url, format!("{TEST_BASE}/sitemap-movies.xml"));
    assert_eq!(requests[0].header_value("Accept-Encoding"), Some("gzip"));
}

#[tokio::test]
async fn list_shows_rejects_unexpected_body_and_rediscovers_base() {
    let old_base = "https://www.sieutamphim.art";
    let cache = fresh_cache_with(old_base);
    let compressed = gzip_bytes(SITEMAP_XML.as_bytes());
    let transport = RoutingTransport::new(move |req| {
        let url = req.url.as_str();
        if url == format!("{old_base}/sitemap-movies.xml") {
            return resp_html("<html>cloudflare challenge</html>");
        }
        if url == "https://www.sieutamphim.tech" {
            return resp_html(SHOW_HTML);
        }
        if url == format!("{TEST_BASE}/sitemap-movies.xml") {
            return resp_with_headers(200, compressed.clone(), vec![("content-encoding", "gzip")]);
        }
        resp(404, "down")
    });
    let shows = resolve::list_shows_with(&transport, TEST_NO_DELAY, &cache, None)
        .await
        .expect("rediscovered sitemap");
    assert_eq!(shows.len(), 4);
    assert_eq!(cache.get(Instant::now()).as_deref(), Some(TEST_BASE));
    let urls = transport.urls();
    assert_eq!(urls[0], format!("{old_base}/sitemap-movies.xml"));
    assert!(urls.contains(&format!("{TEST_BASE}/sitemap-movies.xml")));

    // Without cache and with only broken responses, the error is clean.
    let transport = ScriptedTransport::new(vec![resp_html("<html>nope</html>")]);
    let cache = BaseUrlCache::new();
    let error = resolve::list_shows_with(&transport, TEST_NO_DELAY, &cache, Some(TEST_BASE))
        .await
        .expect_err("unexpected html");
    assert_eq!(error.code, ErrorCode::ListFailed);
}

#[tokio::test]
async fn get_base_url_with_uses_override_and_normalizes() {
    let transport = ScriptedTransport::new(Vec::new());
    let cache = BaseUrlCache::new();
    let base = resolve::get_base_url_with(
        &transport,
        TEST_NO_DELAY,
        &cache,
        Some("HTTPS://WWW.SieutamPhim.Tech/path?q=1"),
    )
    .await
    .expect("base");
    assert_eq!(base, TEST_BASE);
    assert!(transport.requests().is_empty());
}

// ---------------------------------------------------------------------------
// S5a: search (AJAX live search + WP REST fallback) tests
// ---------------------------------------------------------------------------

use super::cover::{
    cache_cover_in, read_cover_from_root, CoverFetchResponse, CoverFetcher, CoverReadError,
    ReqwestCoverFetcher, MAX_COVER_BYTES,
};

fn resp_json(body: impl Into<Vec<u8>>) -> Result<HttpResponse, TransportError> {
    resp_with_headers(
        200,
        body,
        vec![("content-type", "application/json; charset=UTF-8")],
    )
}

fn query_value(url: &str, key: &str) -> Option<String> {
    url::Url::parse(url).ok().and_then(|parsed| {
        parsed
            .query_pairs()
            .find(|(name, _)| name == key)
            .map(|(_, value)| value.into_owned())
    })
}

#[test]
fn parse_wp_rest_search_unescapes_filters_and_dedupes() {
    let json = r#"[
        {"id":1,"title":"Th&#225;m T&#7917; L&#7915;ng Danh Conan","url":"https://www.sieutamphim.tech/xem-phim/conan/","type":"post","subtype":"xem-phim"},
        {"id":2,"title":"Duplicate Conan","url":"https://www.sieutamphim.tech/xem-phim/conan/","type":"post","subtype":"xem-phim"},
        {"id":3,"title":"Series","url":"https://www.sieutamphim.tech/series-phim/other/","type":"post","subtype":"xem-phim"},
        {"id":4,"title":"","url":"https://www.sieutamphim.tech/xem-phim/empty/","type":"post","subtype":"xem-phim"},
        {"id":5,"title":"No URL"},
        {"id":6,"title":"Relative","url":"/xem-phim/relative-show/","type":"post","subtype":"xem-phim"}
    ]"#;
    let items = parse::parse_wp_rest_search(json).expect("wp search parsed");
    assert_eq!(items.len(), 2);
    assert_eq!(items[0].slug, "conan");
    assert_eq!(items[0].title, "Thám Tử Lừng Danh Conan");
    assert_eq!(items[0].url, "/xem-phim/conan/");
    assert_eq!(items[0].poster, None);
    assert_eq!(items[0].lastmod, None);
    assert_eq!(items[1].slug, "relative-show");
    assert_eq!(items[1].title, "Relative");
    assert_eq!(items[1].url, "/xem-phim/relative-show/");

    let error = parse::parse_wp_rest_search(r#"{"code":"rest_no_route"}"#)
        .expect_err("object is not a search result list");
    assert_eq!(error.code, ErrorCode::ParseFailed);
    let error = parse::parse_wp_rest_search("not json").expect_err("invalid json");
    assert_eq!(error.code, ErrorCode::ParseFailed);
}

#[tokio::test]
async fn search_shows_with_live_ajax_maps_fixture_and_sends_expected_headers() {
    let transport = RoutingTransport::new(move |req| {
        if req
            .url
            .starts_with(&format!("{TEST_BASE}/wp-admin/admin-ajax.php?"))
        {
            return resp_json(SEARCH_JSON.as_bytes().to_vec());
        }
        resp(599, "unexpected")
    });
    let cache = BaseUrlCache::new();
    let shows = resolve::search_shows_with(
        &transport,
        TEST_NO_DELAY,
        &cache,
        "  conan  ",
        Some(TEST_BASE),
    )
    .await
    .expect("live search parsed");
    assert_eq!(shows.len(), 12);
    assert_eq!(shows[0].slug, "tham-tu-lung-danh-conan-vietsub-phu-de");
    assert_eq!(shows[0].title, "Thám Tử Lừng Danh Conan [VietSub] Phụ Đề");
    assert_eq!(
        shows[0].url,
        "/xem-phim/tham-tu-lung-danh-conan-vietsub-phu-de/"
    );
    assert_eq!(
        shows[0].poster.as_deref(),
        Some(
            "/wp-content/themes/sieutamphim/assets/posters/tham-tu-lung-danh-conan-vietsub-phu-de.webp?v=1794417039"
        )
    );
    assert_eq!(shows[0].lastmod, None);
    assert!(shows.iter().all(|show| show.url.starts_with("/xem-phim/")
        && show
            .poster
            .as_deref()
            .map(|poster| poster.starts_with("/wp-content/"))
            .unwrap_or(true)));

    let requests = transport.requests.lock().expect("requests lock").clone();
    assert_eq!(requests.len(), 1);
    assert_eq!(
        query_value(&requests[0].url, "action").as_deref(),
        Some("stp_live_search")
    );
    assert_eq!(
        query_value(&requests[0].url, "keyword").as_deref(),
        Some("conan")
    );
    assert_eq!(
        requests[0]
            .headers
            .iter()
            .find(|(name, _)| name.eq_ignore_ascii_case("referer"))
            .map(|(_, value)| value.as_str()),
        Some("https://www.sieutamphim.tech/")
    );
    assert_eq!(
        requests[0]
            .headers
            .iter()
            .find(|(name, _)| name.eq_ignore_ascii_case("x-requested-with"))
            .map(|(_, value)| value.as_str()),
        Some("XMLHttpRequest")
    );
}

#[tokio::test]
async fn search_shows_encodes_keyword_and_returns_empty_for_blank_query_without_network() {
    let transport = ScriptedTransport::new(Vec::new());
    let cache = BaseUrlCache::new();
    for blank in ["", "   ", "\t\n"] {
        let items = resolve::search_shows_with(&transport, TEST_NO_DELAY, &cache, blank, None)
            .await
            .expect("blank query is empty");
        assert!(items.is_empty());
    }
    assert!(transport.requests().is_empty());

    let transport = RoutingTransport::new(move |req| {
        if req.url.contains("admin-ajax.php") {
            return resp_json(br#"{"success":true,"data":{"results":[]}}"#.to_vec());
        }
        if req.url.contains("/wp-json/wp/v2/search") {
            return resp_json(b"[]".to_vec());
        }
        resp(404, "unexpected")
    });
    let cache = BaseUrlCache::new();
    let items = resolve::search_shows_with(
        &transport,
        TEST_NO_DELAY,
        &cache,
        "  tiên hiệp  ",
        Some(TEST_BASE),
    )
    .await
    .expect("empty results are ok");
    assert!(items.is_empty());
    let urls = transport.urls();
    assert_eq!(urls.len(), 2);
    assert_eq!(
        query_value(&urls[0], "keyword").as_deref(),
        Some("tiên hiệp"),
        "url={}",
        urls[0]
    );
    assert_eq!(
        query_value(&urls[1], "search").as_deref(),
        Some("tiên hiệp"),
        "url={}",
        urls[1]
    );
}

#[tokio::test]
async fn search_shows_falls_back_to_wp_rest_when_ajax_fails_or_is_empty() {
    let wp_json = br#"[
        {"id":1,"title":"Th&#225;m T&#7915; Conan","url":"https://www.sieutamphim.tech/xem-phim/conan/","type":"post","subtype":"xem-phim"}
    ]"#;
    let cases: Vec<(&str, Vec<Result<HttpResponse, TransportError>>)> = vec![
        (
            "ajax 404",
            vec![resp(404, "missing"), resp_json(wp_json.to_vec())],
        ),
        (
            "ajax malformed json",
            vec![resp_json(b"not json".to_vec()), resp_json(wp_json.to_vec())],
        ),
        (
            "ajax empty results",
            vec![
                resp_json(br#"{"success":true,"data":{"results":[]}}"#.to_vec()),
                resp_json(wp_json.to_vec()),
            ],
        ),
    ];
    for (label, plan) in cases {
        let transport = ScriptedTransport::new(plan);
        let cache = BaseUrlCache::new();
        let shows =
            resolve::search_shows_with(&transport, TEST_NO_DELAY, &cache, "conan", Some(TEST_BASE))
                .await
                .expect(label);
        assert_eq!(shows.len(), 1, "{label}");
        assert_eq!(shows[0].slug, "conan", "{label}");
        assert_eq!(shows[0].title, "Thám Từ Conan", "{label}");
        assert_eq!(shows[0].url, "/xem-phim/conan/", "{label}");
        assert_eq!(shows[0].poster, None, "{label}");
        let urls = transport.urls();
        assert_eq!(urls.len(), 2, "{label}");
        assert!(
            urls[1].starts_with(&format!("{TEST_BASE}/wp-json/wp/v2/search?")),
            "{label}: {}",
            urls[1]
        );
        assert_eq!(query_value(&urls[1], "search").as_deref(), Some("conan"));
    }

    // AJAX succeeds empty and the fallback also answers empty: no error.
    let transport = RoutingTransport::new(move |req| {
        if req.url.contains("admin-ajax.php") {
            return resp_json(br#"{"success":true,"data":{"results":[]}}"#.to_vec());
        }
        resp_json(b"[]".to_vec())
    });
    let shows = resolve::search_shows_with(
        &transport,
        TEST_NO_DELAY,
        &BaseUrlCache::new(),
        "zzzz",
        Some(TEST_BASE),
    )
    .await
    .expect("both empty is ok");
    assert!(shows.is_empty());
}

#[tokio::test]
async fn search_shows_errors_with_context_when_both_endpoints_fail() {
    let transport = ScriptedTransport::new(vec![resp(404, "no ajax"), resp(400, "bad wp search")]);
    let error = resolve::search_shows_with(
        &transport,
        TEST_NO_DELAY,
        &BaseUrlCache::new(),
        "conan",
        Some(TEST_BASE),
    )
    .await
    .expect_err("both failed");
    assert_eq!(error.code, ErrorCode::SearchFailed);
    let message = error.to_string();
    assert!(message.contains("search_failed"), "message={message}");
    assert!(message.contains("live search"), "message={message}");
    assert!(message.contains("wp search"), "message={message}");
    // 404 and 400 are permanent: each endpoint is tried once.
    assert_eq!(transport.urls().len(), 2);

    // 5xx retries are bounded (initial + 2 retries) and still end as an error.
    let mut plan = vec![resp(503, "busy"), resp(503, "busy"), resp(503, "busy")];
    plan.push(resp(404, "no wp"));
    let transport = ScriptedTransport::new(plan);
    let error = resolve::search_shows_with(
        &transport,
        TEST_NO_DELAY,
        &BaseUrlCache::new(),
        "conan",
        Some(TEST_BASE),
    )
    .await
    .expect_err("both failed after retry");
    assert_eq!(error.code, ErrorCode::SearchFailed);
    assert_eq!(transport.urls().len(), 4);
}

// ---------------------------------------------------------------------------
// S5a: permanent poster cache tests
// ---------------------------------------------------------------------------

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

fn stp_cover_response(
    status: u16,
    content_type: Option<&str>,
    body: Vec<u8>,
) -> CoverFetchResponse {
    CoverFetchResponse {
        status,
        content_type: content_type.map(str::to_string),
        content_length: None,
        content_encoding: None,
        body,
    }
}

fn stp_fake_jpeg() -> Vec<u8> {
    vec![0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, b'J', b'F', b'I', b'F']
}

fn stp_fake_png() -> Vec<u8> {
    vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00]
}

fn stp_fake_webp() -> Vec<u8> {
    let mut bytes = Vec::new();
    bytes.extend_from_slice(b"RIFF");
    bytes.extend_from_slice(&[0x24, 0x00, 0x00, 0x00]);
    bytes.extend_from_slice(b"WEBPVP8 ");
    bytes
}

fn temp_stp_cover_root(name: &str) -> std::path::PathBuf {
    let root = std::env::temp_dir().join(format!(
        "drplay-stp-cover-test-{}-{name}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&root);
    root
}

const STP_POSTER: &str = "/wp-content/themes/sieutamphim/assets/posters/show-a.webp?v=1794417039";

#[tokio::test]
async fn stp_cover_cache_downloads_once_writes_file_reuses_and_never_deletes() {
    let root = temp_stp_cover_root("download-reuse");
    let webp = stp_fake_webp();
    let fetcher = ScriptedCoverFetcher::new(vec![Ok(stp_cover_response(
        200,
        Some("image/webp"),
        webp.clone(),
    ))]);

    let first = cache_cover_in(&root, &fetcher, "show-a", STP_POSTER, TEST_BASE)
        .await
        .expect("first cache downloads");
    assert_eq!(first, root.join("show-a.webp"));
    assert_eq!(std::fs::read(&first).expect("written cover"), webp);
    assert_eq!(fetcher.urls(), vec![format!("{TEST_BASE}{STP_POSTER}")]);
    let tmp_count = std::fs::read_dir(&root)
        .expect("root exists")
        .filter_map(Result::ok)
        .filter(|entry| entry.file_name().to_string_lossy().ends_with(".tmp"))
        .count();
    assert_eq!(tmp_count, 0, "atomic write must not leave a .tmp file");

    let second = cache_cover_in(&root, &fetcher, "show-a", STP_POSTER, TEST_BASE)
        .await
        .expect("second call reuses");
    assert_eq!(second, first);
    assert_eq!(fetcher.urls().len(), 1, "reuse must not hit the network");
    assert_eq!(std::fs::read(&second).expect("cover kept"), webp);

    // Any allowed existing extension is reused untouched, even with a URL
    // whose remote bytes would be different.
    std::fs::create_dir_all(&root).unwrap();
    let existing = root.join("da-co.png");
    std::fs::write(&existing, &stp_fake_png()).unwrap();
    let no_network = ScriptedCoverFetcher::new(Vec::new());
    let reused = cache_cover_in(
        &root,
        &no_network,
        "da-co",
        "https://www.sieutamphim.tech/wp-content/themes/sieutamphim/assets/posters/da-co.webp",
        TEST_BASE,
    )
    .await
    .expect("existing ext reused");
    assert_eq!(reused, existing);
    assert!(no_network.urls().is_empty());
    assert_eq!(std::fs::read(&existing).unwrap(), stp_fake_png());

    // Caching another show never removes earlier files.
    let fetcher = ScriptedCoverFetcher::new(vec![Ok(stp_cover_response(
        200,
        Some("image/webp"),
        stp_fake_webp(),
    ))]);
    let other = cache_cover_in(&root, &fetcher, "show-b", STP_POSTER, TEST_BASE)
        .await
        .expect("second show cached");
    assert_eq!(other, root.join("show-b.webp"));
    assert!(first.is_file(), "previous cover file must survive");
    assert!(existing.is_file(), "existing png cover must survive");

    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn stp_cover_cache_accepts_same_origin_absolute_url_gzip_and_sniffs_images() {
    let root = temp_stp_cover_root("sniff");
    let base = "http://127.0.0.1:8080";
    let jpeg = stp_fake_jpeg();
    let png = stp_fake_png();
    let webp = stp_fake_webp();
    let gz_webp = gzip_bytes(&webp);
    let mut gzip_response = stp_cover_response(200, Some("image/webp"), gz_webp);
    gzip_response.content_encoding = Some("gzip".to_string());

    let fetcher = ScriptedCoverFetcher::new(vec![
        Ok(stp_cover_response(
            200,
            Some("image/jpeg; charset=binary"),
            jpeg.clone(),
        )),
        Ok(stp_cover_response(200, Some("image/png"), png.clone())),
        Ok(gzip_response),
    ]);

    let jpg = cache_cover_in(
        &root,
        &fetcher,
        "phim-jpg",
        "http://127.0.0.1:8080/wp-content/themes/sieutamphim/assets/posters/phim-jpg.webp?v=1",
        base,
    )
    .await
    .expect("absolute same-origin url cached");
    assert_eq!(jpg, root.join("phim-jpg.jpg"));
    assert_eq!(std::fs::read(&jpg).unwrap(), jpeg);

    let png_path = cache_cover_in(&root, &fetcher, "phim-png", STP_POSTER, base)
        .await
        .expect("png sniffed from content");
    assert_eq!(png_path, root.join("phim-png.png"));
    assert_eq!(std::fs::read(&png_path).unwrap(), png);

    let webp_path = cache_cover_in(&root, &fetcher, "phim-webp", STP_POSTER, base)
        .await
        .expect("gzipped webp decoded and cached");
    assert_eq!(webp_path, root.join("phim-webp.webp"));
    assert_eq!(std::fs::read(&webp_path).unwrap(), webp);

    assert_eq!(
        fetcher.urls(),
        vec![
            format!("{base}/wp-content/themes/sieutamphim/assets/posters/phim-jpg.webp?v=1"),
            format!("{base}{STP_POSTER}"),
            format!("{base}{STP_POSTER}"),
        ]
    );

    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn stp_cover_cache_rejects_bad_slug_and_poster_without_network() {
    let root = temp_stp_cover_root("bad-input");
    for slug in [
        "",
        "../x",
        "a/b",
        "a b",
        "a.b",
        &"a".repeat(201),
        "show-a\u{0000}",
    ] {
        let fetcher = ScriptedCoverFetcher::new(Vec::new());
        let error = cache_cover_in(&root, &fetcher, slug, STP_POSTER, TEST_BASE)
            .await
            .expect_err("bad slug rejected");
        assert_eq!(error.code, ErrorCode::InvalidInput, "slug={slug:?}");
        assert!(fetcher.urls().is_empty(), "slug={slug:?}");
    }
    for poster in [
        "",
        "//evil.example/a.webp",
        "https://evil.example/a.webp",
        "http://www.sieutamphim.tech/a.webp",
        "https://www.sieutamphim.tech:8443/a.webp",
        "https://user@www.sieutamphim.tech/a.webp",
        "https://user:pass@www.sieutamphim.tech/a.webp",
        "file:///c:/a.webp",
        "javascript:alert(1)",
        "/wp-content/../secret.webp",
        "/wp-content//evil.webp",
        "wp-content/themes/sieutamphim/assets/posters/a.webp",
        "/a b.webp",
        "/a\\b.webp",
    ] {
        let fetcher = ScriptedCoverFetcher::new(Vec::new());
        let error = cache_cover_in(&root, &fetcher, "show-a", poster, TEST_BASE)
            .await
            .expect_err("bad poster rejected");
        assert_eq!(error.code, ErrorCode::InvalidInput, "poster={poster:?}");
        assert!(fetcher.urls().is_empty(), "poster={poster:?}");
    }
    // Another local port is a different origin and is rejected too.
    let fetcher = ScriptedCoverFetcher::new(Vec::new());
    let error = cache_cover_in(
        &root,
        &fetcher,
        "show-a",
        "http://127.0.0.1:9999/a.webp",
        "http://127.0.0.1:8080",
    )
    .await
    .expect_err("other port rejected");
    assert_eq!(error.code, ErrorCode::InvalidInput);
    assert!(fetcher.urls().is_empty());
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn stp_cover_cache_rejects_non_image_oversize_and_network_failures() {
    let root = temp_stp_cover_root("reject");
    let cases = [
        (
            "html content-type",
            stp_cover_response(200, Some("text/html"), stp_fake_jpeg()),
        ),
        (
            "missing content-type",
            stp_cover_response(200, None, stp_fake_jpeg()),
        ),
        (
            "image content-type but html bytes",
            stp_cover_response(
                200,
                Some("image/jpeg"),
                b"<html>not an image</html>".to_vec(),
            ),
        ),
        (
            "svg image rejected",
            stp_cover_response(
                200,
                Some("image/svg+xml"),
                b"<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>".to_vec(),
            ),
        ),
        (
            "empty body",
            stp_cover_response(200, Some("image/jpeg"), Vec::new()),
        ),
    ];
    for (label, response) in cases {
        let fetcher = ScriptedCoverFetcher::new(vec![Ok(response)]);
        let error = cache_cover_in(&root, &fetcher, "bad", STP_POSTER, TEST_BASE)
            .await
            .expect_err(label);
        assert_eq!(error.code, ErrorCode::CoverFailed, "{label}: {error}");
    }

    let mut oversize = stp_fake_webp();
    oversize.resize(MAX_COVER_BYTES + 1, 0);
    let fetcher = ScriptedCoverFetcher::new(vec![Ok(stp_cover_response(
        200,
        Some("image/webp"),
        oversize,
    ))]);
    let error = cache_cover_in(&root, &fetcher, "too-big", STP_POSTER, TEST_BASE)
        .await
        .expect_err("oversize rejected");
    assert_eq!(error.code, ErrorCode::CoverFailed);
    assert!(error.to_string().contains("size"), "error={error}");

    let mut declared = stp_cover_response(200, Some("image/webp"), stp_fake_webp());
    declared.content_length = Some(MAX_COVER_BYTES as u64 + 1);
    let fetcher = ScriptedCoverFetcher::new(vec![Ok(declared)]);
    let error = cache_cover_in(&root, &fetcher, "declared-big", STP_POSTER, TEST_BASE)
        .await
        .expect_err("declared content-length oversize rejected");
    assert_eq!(error.code, ErrorCode::CoverFailed);

    // Timeout retries twice (bounded) then fails with context.
    let fetcher = ScriptedCoverFetcher::new(vec![
        Err(TransportError::new(TransportErrorKind::Timeout, "slow")),
        Err(TransportError::new(TransportErrorKind::Timeout, "slow")),
        Err(TransportError::new(TransportErrorKind::Timeout, "slow")),
    ]);
    let error = cache_cover_in(&root, &fetcher, "timeout", STP_POSTER, TEST_BASE)
        .await
        .expect_err("timeout fails");
    assert_eq!(error.code, ErrorCode::CoverFailed);
    assert!(error.to_string().contains("timeout"), "error={error}");
    assert_eq!(fetcher.urls().len(), 3, "initial + 2 retries");

    // 5xx retries twice; 404 is permanent (no retry).
    let fetcher = ScriptedCoverFetcher::new(vec![
        Ok(stp_cover_response(503, None, Vec::new())),
        Ok(stp_cover_response(503, None, Vec::new())),
        Ok(stp_cover_response(503, None, Vec::new())),
    ]);
    let error = cache_cover_in(&root, &fetcher, "busy", STP_POSTER, TEST_BASE)
        .await
        .expect_err("503 fails");
    assert_eq!(error.code, ErrorCode::CoverFailed);
    assert_eq!(fetcher.urls().len(), 3);

    let fetcher = ScriptedCoverFetcher::new(vec![Ok(stp_cover_response(404, None, Vec::new()))]);
    let error = cache_cover_in(&root, &fetcher, "missing", STP_POSTER, TEST_BASE)
        .await
        .expect_err("404 fails");
    assert_eq!(error.code, ErrorCode::CoverNotFound);
    assert_eq!(error.code.as_str(), "cover_not_found");
    assert_eq!(fetcher.urls().len(), 1);

    for status in [404u16, 410] {
        let fetcher =
            ScriptedCoverFetcher::new(vec![Ok(stp_cover_response(status, None, Vec::new()))]);
        let error = cache_cover_in(&root, &fetcher, "gone", STP_POSTER, TEST_BASE)
            .await
            .expect_err("404/410 is a permanent miss");
        assert_eq!(error.code, ErrorCode::CoverNotFound);
        assert_eq!(fetcher.urls().len(), 1, "status {status} must not retry");
    }

    for slug in [
        "bad",
        "too-big",
        "declared-big",
        "timeout",
        "busy",
        "missing",
    ] {
        assert!(
            !root.join(format!("{slug}.webp")).exists()
                && !root.join(format!("{slug}.jpg")).exists()
                && !root.join(format!("{slug}.png")).exists(),
            "{slug} must not be written"
        );
    }
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn stp_cover_read_serves_only_valid_files_under_root() {
    let root = temp_stp_cover_root("read");
    std::fs::create_dir_all(&root).unwrap();
    let webp = stp_fake_webp();
    std::fs::write(root.join("show-a.webp"), &webp).unwrap();

    let (bytes, mime) = read_cover_from_root(&root, &root.join("show-a.webp").to_string_lossy())
        .expect("serves cached cover");
    assert_eq!(bytes, webp);
    assert_eq!(mime, "image/webp");

    for bad in [
        "",
        "../secret.webp",
        "show-a.exe",
        "show a.webp",
        "show-a.webp/..",
        "show-a.svg",
        "..webp",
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

fn real_stp_jpeg_cover(width: u32, height: u32) -> Vec<u8> {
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
async fn stp_cover_cache_resizes_large_image_to_thumb_and_prefers_thumb() {
    let root = temp_stp_cover_root("resize-thumb");
    let big = real_stp_jpeg_cover(1024, 512);
    let fetcher = ScriptedCoverFetcher::new(vec![Ok(stp_cover_response(
        200,
        Some("image/jpeg"),
        big.clone(),
    ))]);
    let thumb = cache_cover_in(&root, &fetcher, "show-lon", STP_POSTER, TEST_BASE)
        .await
        .expect("large cover cached");
    assert_eq!(thumb, root.join("show-lon.thumb.jpg"));
    assert!(
        !root.join("show-lon.jpg").exists(),
        "original must not be kept"
    );
    let bytes = std::fs::read(&thumb).expect("thumb written");
    assert_ne!(bytes, big);
    let img = image::load_from_memory(&bytes).expect("thumb is decodable");
    assert_eq!((img.width(), img.height()), (256, 128));

    let no_network = ScriptedCoverFetcher::new(Vec::new());
    let reused = cache_cover_in(&root, &no_network, "show-lon", STP_POSTER, TEST_BASE)
        .await
        .expect("thumb reused");
    assert_eq!(reused, thumb);
    assert!(no_network.urls().is_empty());

    std::fs::write(root.join("show-lon.jpg"), &big).unwrap();
    let still_thumb = cache_cover_in(&root, &no_network, "show-lon", STP_POSTER, TEST_BASE)
        .await
        .expect("thumb preferred");
    assert_eq!(still_thumb, thumb);
    assert!(no_network.urls().is_empty());
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn stp_cover_cache_keeps_small_image_bytes_unchanged() {
    let root = temp_stp_cover_root("small-unchanged");
    let small = real_stp_jpeg_cover(200, 100);
    let fetcher = ScriptedCoverFetcher::new(vec![Ok(stp_cover_response(
        200,
        Some("image/jpeg"),
        small.clone(),
    ))]);
    let path = cache_cover_in(&root, &fetcher, "show-nho", STP_POSTER, TEST_BASE)
        .await
        .expect("small cover cached");
    assert_eq!(path, root.join("show-nho.jpg"));
    assert_eq!(std::fs::read(&path).unwrap(), small);
    assert!(!root.join("show-nho.thumb.jpg").exists());
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn stp_cover_module_has_no_delete_directory_logic() {
    let source = include_str!("cover.rs");
    assert!(
        !source.contains("remove_dir_all"),
        "the permanent stp-covers directory must never be deleted"
    );
    assert!(
        !source.contains("clear_stp_covers") && !source.contains("evict"),
        "no eviction helper may exist for permanent stp-covers"
    );
}

// ---------------------------------------------------------------------------
// S5b: incremental sitemap updates tests (video_source_2_fetch_updates)
// ---------------------------------------------------------------------------

fn sitemap_updates_transport() -> ScriptedTransport {
    ScriptedTransport::new(vec![resp(200, SITEMAP_UPDATES_XML.as_bytes().to_vec())])
}

#[tokio::test]
async fn updates_fixture_filters_by_utc_instant_and_reports_latest() {
    let cache = fresh_cache_with(TEST_BASE);
    let page = resolve::fetch_updates_with(
        &sitemap_updates_transport(),
        TEST_NO_DELAY,
        &cache,
        None,
        Some(TEST_BASE),
    )
    .await
    .expect("baseline page");
    assert_eq!(
        page.shows
            .iter()
            .map(|show| show.slug.as_str())
            .collect::<Vec<_>>(),
        vec!["show-c", "show-b", "show-a", "show-e", "show-old", "show-d"],
        "chronological desc by parsed UTC instant; shows without lastmod last"
    );
    assert_eq!(
        page.latest_modified.as_deref(),
        Some("2026-12-28T06:00:00-05:00"),
        "latest is the max instant across the whole sitemap"
    );
    let show_c = &page.shows[0];
    assert_eq!(show_c.title, "Show C");
    assert_eq!(
        show_c.poster.as_deref(),
        Some("/wp-content/themes/sieutamphim/assets/posters/show-c.webp?v=2")
    );

    // Strictly newer than 10:00Z: the +02:00 tie (12:00+02:00 == 10:00Z) is
    // excluded, only 11:00Z (06:00-05:00) remains.
    let after_ten = resolve::fetch_updates_with(
        &sitemap_updates_transport(),
        TEST_NO_DELAY,
        &cache,
        Some("2026-12-28T10:00:00+00:00"),
        Some(TEST_BASE),
    )
    .await
    .expect("after 10:00Z");
    assert_eq!(
        after_ten
            .shows
            .iter()
            .map(|show| show.slug.as_str())
            .collect::<Vec<_>>(),
        vec!["show-c"]
    );
    assert_eq!(
        after_ten.latest_modified.as_deref(),
        Some("2026-12-28T06:00:00-05:00")
    );

    let after_ten_thirty = resolve::fetch_updates_with(
        &sitemap_updates_transport(),
        TEST_NO_DELAY,
        &cache,
        Some("2026-12-28T12:30:00+02:00"),
        Some(TEST_BASE),
    )
    .await
    .expect("after 10:30Z");
    assert_eq!(
        after_ten_thirty
            .shows
            .iter()
            .map(|show| show.slug.as_str())
            .collect::<Vec<_>>(),
        vec!["show-c"]
    );

    // Cursor at the latest instant: no shows, latest still reported.
    let at_latest = resolve::fetch_updates_with(
        &sitemap_updates_transport(),
        TEST_NO_DELAY,
        &cache,
        Some("2026-12-28T11:00:00Z"),
        Some(TEST_BASE),
    )
    .await
    .expect("at latest");
    assert!(at_latest.shows.is_empty());
    assert_eq!(
        at_latest.latest_modified.as_deref(),
        Some("2026-12-28T06:00:00-05:00")
    );

    let after_eve = resolve::fetch_updates_with(
        &sitemap_updates_transport(),
        TEST_NO_DELAY,
        &cache,
        Some("2026-12-27T23:30:00Z"),
        Some(TEST_BASE),
    )
    .await
    .expect("after dec 27 23:30Z");
    assert_eq!(
        after_eve
            .shows
            .iter()
            .map(|show| show.slug.as_str())
            .collect::<Vec<_>>(),
        vec!["show-c", "show-b", "show-a"]
    );
}

#[tokio::test]
async fn updates_request_uses_single_movies_sitemap_and_blank_cursor_returns_all() {
    let transport = sitemap_updates_transport();
    let cache = fresh_cache_with(TEST_BASE);
    let page = resolve::fetch_updates_with(
        &transport,
        TEST_NO_DELAY,
        &cache,
        Some("   "),
        Some(TEST_BASE),
    )
    .await
    .expect("blank cursor treated as baseline");
    assert_eq!(page.shows.len(), 6);
    let requests = transport.requests();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].url, format!("{TEST_BASE}/sitemap-movies.xml"));
    assert_eq!(requests[0].header_value("Accept-Encoding"), Some("gzip"));
}

#[tokio::test]
async fn updates_reject_invalid_cursor_before_network() {
    let cache = fresh_cache_with(TEST_BASE);
    for invalid in ["yesterday; drop", "2026-13-01T00:00:00Z", "2026-12-28"] {
        let transport = ScriptedTransport::new(Vec::new());
        let error = resolve::fetch_updates_with(
            &transport,
            TEST_NO_DELAY,
            &cache,
            Some(invalid),
            Some(TEST_BASE),
        )
        .await
        .expect_err("invalid cursor rejected");
        assert_eq!(error.code, ErrorCode::InvalidInput, "input={invalid}");
        assert!(error.to_string().contains("invalid_input"), "error={error}");
        assert!(
            transport.requests().is_empty(),
            "no network for invalid cursor {invalid}"
        );
    }
}

#[tokio::test]
async fn updates_empty_sitemap_has_no_shows_and_no_latest() {
    let empty = r#"<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"></urlset>"#;
    let transport = ScriptedTransport::new(vec![resp(200, empty.as_bytes().to_vec())]);
    let cache = fresh_cache_with(TEST_BASE);
    let page =
        resolve::fetch_updates_with(&transport, TEST_NO_DELAY, &cache, None, Some(TEST_BASE))
            .await
            .expect("empty sitemap");
    assert!(page.shows.is_empty());
    assert_eq!(page.latest_modified, None);

    // A sitemap whose entries have no lastmod: baseline returns everything,
    // latest is None, incremental with a cursor returns nothing.
    let no_lastmod = r#"<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://www.sieutamphim.tech/xem-phim/no-date/</loc></url></urlset>"#;
    let transport = ScriptedTransport::new(vec![
        resp(200, no_lastmod.as_bytes().to_vec()),
        resp(200, no_lastmod.as_bytes().to_vec()),
    ]);
    let baseline =
        resolve::fetch_updates_with(&transport, TEST_NO_DELAY, &cache, None, Some(TEST_BASE))
            .await
            .expect("baseline without lastmod");
    assert_eq!(baseline.shows.len(), 1);
    assert_eq!(baseline.latest_modified, None);
    let filtered = resolve::fetch_updates_with(
        &transport,
        TEST_NO_DELAY,
        &cache,
        Some("2026-12-01T00:00:00Z"),
        Some(TEST_BASE),
    )
    .await
    .expect("cursor filters out undated shows");
    assert!(filtered.shows.is_empty());
    assert_eq!(filtered.latest_modified, None);
}

#[tokio::test]
async fn updates_http_errors_retry_bounded_and_malformed_body_reports_list_failed() {
    let cache = fresh_cache_with(TEST_BASE);
    let transport = ScriptedTransport::new(vec![
        resp(500, "server error"),
        resp(500, "server error"),
        resp(500, "server error"),
    ]);
    let error =
        resolve::fetch_updates_with(&transport, TEST_NO_DELAY, &cache, None, Some(TEST_BASE))
            .await
            .expect_err("500 fails");
    assert_eq!(error.code, ErrorCode::ListFailed);
    assert!(error.to_string().contains("500"), "error={error}");
    assert_eq!(transport.requests().len(), 3, "GET retried twice");

    let transport = ScriptedTransport::new(vec![resp(404, "not found")]);
    let error =
        resolve::fetch_updates_with(&transport, TEST_NO_DELAY, &cache, None, Some(TEST_BASE))
            .await
            .expect_err("404 fails");
    assert_eq!(error.code, ErrorCode::ListFailed);
    assert_eq!(transport.requests().len(), 1, "404 not retried");

    let transport = ScriptedTransport::new(vec![resp_html("<html>nope</html>")]);
    let error =
        resolve::fetch_updates_with(&transport, TEST_NO_DELAY, &cache, None, Some(TEST_BASE))
            .await
            .expect_err("html body is not a sitemap");
    assert_eq!(error.code, ErrorCode::ListFailed);
    assert_eq!(transport.requests().len(), 1);
}

// ---------------------------------------------------------------------------
// Live tests (ignored: hit the real site + media CDN)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "hits live sieutamphim live-search AJAX"]
async fn live_search_conan() {
    let shows = resolve::search_shows("conan", None)
        .await
        .expect("live search conan");
    println!("[live_search_conan] count={}", shows.len());
    for show in shows.iter().take(5) {
        println!(
            "  slug={} title={:?} url={} poster={:?}",
            show.slug,
            show.title,
            show.url,
            show.poster.as_deref().map(client::short_url)
        );
    }
    assert!(!shows.is_empty(), "expected live search hits for conan");
    assert!(
        shows.iter().any(|show| show.slug.contains("conan")),
        "expected at least one conan show"
    );
    assert!(shows
        .iter()
        .all(|show| show.url.starts_with("/xem-phim/") && !show.url.contains("sieutamphim")));
    assert!(shows
        .iter()
        .filter_map(|show| show.poster.as_deref())
        .all(|poster| poster.starts_with("/wp-content/") && !poster.contains("://")));
}

#[tokio::test]
#[ignore = "hits live sieutamphim poster asset"]
async fn live_cache_cover_dragon() {
    let base = resolve::get_base_url(None).await.expect("live base url");
    let detail = resolve::fetch_show(DRAGON_SLUG, None)
        .await
        .expect("live fetch show");
    let poster = detail.poster.clone().expect("live show poster");
    let root = temp_stp_cover_root("live");
    let fetcher = ReqwestCoverFetcher::new(&base).expect("live cover client");
    let path = cache_cover_in(&root, &fetcher, DRAGON_SLUG, &poster, &base)
        .await
        .expect("live cache cover");
    let bytes = std::fs::read(&path).expect("cached cover bytes");
    let is_webp = bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP";
    println!(
        "[live_cache_cover_dragon] file={} bytes={} webp={} poster={}",
        path.file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_default(),
        bytes.len(),
        is_webp,
        client::short_url(&poster)
    );
    assert!(!bytes.is_empty(), "cached cover must not be empty");
    assert!(is_webp, "expected a WebP poster from the live site");
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
#[ignore = "hits live sieutamphim sitemap"]
async fn live_list_shows() {
    let shows = resolve::list_shows(None).await.expect("live list_shows");
    println!(
        "[live_list_shows] count={} first={} title={:?} lastmod={:?} poster={:?}",
        shows.len(),
        shows.first().map(|s| s.slug.as_str()).unwrap_or(""),
        shows.first().map(|s| s.title.as_str()).unwrap_or(""),
        shows.first().and_then(|s| s.lastmod.clone()),
        shows.first().and_then(|s| s.poster.clone()),
    );
    assert!(
        shows.len() > 3000,
        "expected ~3392 shows, got {}",
        shows.len()
    );
    assert!(shows
        .iter()
        .any(|show| show.slug == "thuy-thu-mat-trang-htv3-long-tieng"));
    assert!(shows.iter().all(|show| show
        .poster
        .as_deref()
        .map(|p| p.starts_with("/wp-content/"))
        .unwrap_or(true)));
}

#[tokio::test]
#[ignore = "hits live sieutamphim sitemap"]
async fn live_fetch_updates() {
    let baseline = resolve::fetch_updates(None, None)
        .await
        .expect("live fetch_updates baseline");
    let latest = baseline.latest_modified.clone();
    println!(
        "[live_fetch_updates] baseline shows={} latest={:?} first={:?} last={:?}",
        baseline.shows.len(),
        latest,
        baseline
            .shows
            .first()
            .map(|show| (show.slug.as_str(), show.lastmod.as_deref())),
        baseline
            .shows
            .last()
            .map(|show| (show.slug.as_str(), show.lastmod.as_deref())),
    );
    assert!(
        baseline.shows.len() > 3000,
        "expected ~3392 shows, got {}",
        baseline.shows.len()
    );
    let latest = latest.expect("sitemap has a lastmod");
    let after = resolve::fetch_updates(Some(&latest), None)
        .await
        .expect("live fetch_updates after latest");
    println!(
        "[live_fetch_updates] after={} shows={} latest={:?}",
        latest,
        after.shows.len(),
        after.latest_modified
    );
    assert!(
        after.shows.is_empty(),
        "cursor at latest should return no shows, got {}",
        after.shows.len()
    );
}

#[tokio::test]
#[ignore = "hits live sieutamphim show + episode pages"]
async fn live_fetch_show() {
    let detail = resolve::fetch_show(DRAGON_SLUG, None)
        .await
        .expect("live fetch_show");
    println!(
        "[live_fetch_show] slug={} title={:?} current_ep={:?} servers={:?} episodes={} first={:?} last={:?} poster={:?}",
        detail.slug,
        detail.title,
        detail.current_ep,
        detail.servers,
        detail.episodes.len(),
        detail.episodes.first().map(|e| (e.ep.as_str(), e.has_hx, e.has_kp)),
        detail.episodes.last().map(|e| (e.ep.as_str(), e.has_hx, e.has_kp)),
        detail.poster,
    );
    assert_eq!(detail.slug, DRAGON_SLUG);
    assert!(!detail.title.is_empty());
    assert!(
        detail.episodes.len() >= 100,
        "got {}",
        detail.episodes.len()
    );
    assert!(detail.servers.iter().any(|s| s == "hx"));
    assert_eq!(detail.episodes[0].ep, "1");
}

#[tokio::test]
#[ignore = "hits live sieutamphim + abysscdn + sssrr chunk API"]
async fn live_resolve_hx() {
    let result = resolve::resolve_stream(DRAGON_SLUG, "1", None, Some("360"), None)
        .await
        .expect("live resolve hx");
    println!(
        "[live_resolve_hx] engine={} server={} quality={:?} size={:?} md5_id={:?} res_id={:?} abyss_slug={:?} chunk_size={:?} services={} title={:?}",
        result.engine,
        result.server,
        result.quality,
        result.size,
        result.md5_id,
        result.res_id,
        result.abyss_slug,
        result.chunk_size,
        result.services.len(),
        result.title,
    );
    assert_eq!(result.engine, "hx");
    assert!(result.services.len() >= 10);
    let md5_id = result.md5_id.expect("md5_id");
    let res_id = result.res_id.expect("res_id");
    let size = result.size.expect("size");
    let chunk_size = result.chunk_size.expect("chunk_size");
    let token = crypto::chunk_token(md5_id, res_id, size, chunk_size, 0);
    let client = reqwest::Client::builder()
        .user_agent(client::USER_AGENT)
        .use_rustls_tls()
        .timeout(Duration::from_secs(30))
        .build()
        .expect("client");
    let mut ok = None;
    let mut attempts = Vec::new();
    for host in result.services.iter().take(3) {
        let url = crypto::sora_chunk_url(host, size, &token);
        let response = client
            .get(&url)
            .header("Referer", "https://abysscdn.com/")
            .header("Accept-Encoding", "identity")
            .header("Range", "bytes=0-65535")
            .send()
            .await;
        match response {
            Ok(resp) => {
                let status = resp.status().as_u16();
                let content_range = resp
                    .headers()
                    .get("content-range")
                    .and_then(|value| value.to_str().ok())
                    .map(str::to_string);
                let bytes = resp.bytes().await.unwrap_or_default();
                let has_ftyp = bytes.windows(4).any(|window| window == b"ftyp");
                println!(
                    "[live_resolve_hx] chunk host={} status={} content-range={:?} bytes={} ftyp={}",
                    host,
                    status,
                    content_range,
                    bytes.len(),
                    has_ftyp
                );
                attempts.push(format!("{host}:{status}:{}", bytes.len()));
                if (status == 200 || status == 206) && has_ftyp {
                    ok = Some((host.clone(), status, bytes.len()));
                    break;
                }
            }
            Err(error) => {
                println!("[live_resolve_hx] chunk host={} error={}", host, error);
                attempts.push(format!("{host}:err"));
            }
        }
    }
    assert!(
        ok.is_some(),
        "no service host returned an MP4 chunk with ftyp; attempts={attempts:?}"
    );
}

#[tokio::test]
#[ignore = "hits live sieutamphim + kkphimplayer CDN"]
async fn live_resolve_kp() {
    let result = resolve::resolve_stream(BRIDGERTON_SLUG, "1", Some("kp"), None, None)
        .await
        .expect("live resolve kp");
    println!(
        "[live_resolve_kp] engine={} server={} quality={:?} m3u8={:?} variant={:?}",
        result.engine, result.server, result.quality, result.m3u8_url, result.variant_url
    );
    assert_eq!(result.engine, "kp");
    assert_eq!(result.server, "kp");
    let master = result.m3u8_url.expect("m3u8 url");
    assert!(master.contains("kkphimplayer"), "master={master}");
    if let Some(variant) = result.variant_url.as_deref() {
        assert!(variant.contains("kkphimplayer"), "variant={variant}");
        assert!(variant.contains(".m3u8"), "variant={variant}");
    }
    let client = reqwest::Client::builder()
        .user_agent(client::USER_AGENT)
        .use_rustls_tls()
        .timeout(Duration::from_secs(25))
        .build()
        .expect("client");
    let response = client.get(&master).send().await.expect("master fetch");
    let status = response.status().as_u16();
    let text = response.text().await.expect("master body");
    println!(
        "[live_resolve_kp] master status={} len={} has_stream_inf={}",
        status,
        text.len(),
        text.contains("#EXT-X-STREAM-INF")
    );
    assert_eq!(status, 200);
    assert!(text.starts_with("#EXTM3U"));
    assert!(text.contains("#EXT-X-STREAM-INF"));
}

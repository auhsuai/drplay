//! Offline tests for Slice C4: language sorting, Thapcam/Cakhia providers,
//! redirector discovery + fingerprint cache, and Cakhia Referer/CDN fallback.

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::Mutex;

use super::client::{HttpRequest, HttpResponse, SportsTransport, TransportError, TransportErrorKind};
use super::discovery::{self, DiscoveryCache, DISCOVERY_CACHE_TTL_SECS};
use super::error::ErrorCode;
use super::providers::{cakhia, thapcam};
use super::sources::{self, SportsMatchInfo};
use super::time;
use super::types::{SportsStreamSource, LANGUAGE_EN, LANGUAGE_VI};
use crate::source_registry::SportsSourcePlan;

#[derive(Clone)]
enum Reply {
    Ok {
        status: u16,
        body: String,
        headers: Vec<(String, String)>,
        final_url: Option<String>,
    },
    Redirect(String),
    Err(TransportErrorKind),
}

impl Reply {
    fn ok(body: impl Into<String>) -> Self {
        Self::Ok {
            status: 200,
            body: body.into(),
            headers: Vec::new(),
            final_url: None,
        }
    }

    fn status(status: u16, body: impl Into<String>) -> Self {
        Self::Ok {
            status,
            body: body.into(),
            headers: Vec::new(),
            final_url: None,
        }
    }
}

#[derive(Clone, Debug)]
struct RecordedCall {
    url: String,
    headers: Vec<(String, String)>,
}

impl RecordedCall {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }
}

struct ScriptedTransport {
    routes: HashMap<String, Reply>,
    calls: Mutex<Vec<RecordedCall>>,
}

impl ScriptedTransport {
    fn new(routes: &[(&str, Reply)]) -> Self {
        let mut map = HashMap::new();
        for (url, reply) in routes {
            map.insert((*url).to_string(), reply.clone());
        }
        Self {
            routes: map,
            calls: Mutex::new(Vec::new()),
        }
    }

    fn calls(&self) -> Vec<RecordedCall> {
        self.calls.lock().expect("calls lock").clone()
    }

    fn count_for(&self, url: &str) -> usize {
        self.calls()
            .iter()
            .filter(|call| call.url == url)
            .count()
    }
}

impl SportsTransport for ScriptedTransport {
    fn send(
        &self,
        req: HttpRequest,
    ) -> Pin<Box<dyn Future<Output = Result<HttpResponse, TransportError>> + Send + '_>> {
        Box::pin(async move {
            self.calls.lock().expect("calls lock").push(RecordedCall {
                url: req.url.clone(),
                headers: req.headers.clone(),
            });
            match self.routes.get(&req.url) {
                Some(Reply::Ok {
                    status,
                    body,
                    headers,
                    final_url,
                }) => Ok(HttpResponse {
                    status: *status,
                    body: body.clone().into_bytes(),
                    headers: headers.clone(),
                    final_url: final_url.clone().or_else(|| Some(req.url)),
                }),
                Some(Reply::Redirect(location)) => Ok(HttpResponse {
                    status: 301,
                    body: Vec::new(),
                    headers: vec![("Location".to_string(), location.clone())],
                    final_url: None,
                }),
                Some(Reply::Err(kind)) => Err(TransportError::new(*kind, "scripted failure")),
                None => Ok(HttpResponse {
                    status: 404,
                    body: b"not found".to_vec(),
                    headers: Vec::new(),
                    final_url: Some(req.url),
                }),
            }
        })
    }
}

const THAPCAM_ORIGIN: &str = "https://new-thapcam.example";
const THAPCAM_FINGERPRINT_URL: &str =
    "https://new-thapcam.example/api/livestream/matches/?sortCompetition=desc&day=today&limit=1";
const THAPCAM_TODAY_URL: &str =
    "https://new-thapcam.example/api/livestream/matches/?sortCompetition=desc&day=today&limit=50";
const THAPCAM_TOMORROW_URL: &str =
    "https://new-thapcam.example/api/livestream/matches/?sortCompetition=desc&day=tomorrow&limit=50";
const THAPCAM_REDIRECT_URL: &str = "https://thapcam.now/";
const THAPCAM_EMPTY_JSON: &str = r#"{"success":true,"data":{"total":0,"matches":[]}}"#;
const VSC_MASTER_URL: &str = "https://cdn.test/vsc-signed.m3u8?token=SECRET1";
const VSC_SEGMENT_URL: &str = "https://cdn.test/vsc/seg1.ts";
const SAOKE_URL: &str = "https://cdn.test/saoke-signed.m3u8?token=SECRET2";
const NHADAI_URL: &str = "https://cdn.test/nhadai-signed.m3u8?token=SECRET3";
const ENGLISH_MASTER_URL: &str = "https://cdn.test/en/master.m3u8";
const ENGLISH_VARIANT_URL: &str = "https://cdn.test/en/variant.m3u8";
const ENGLISH_SEGMENT_URL: &str = "https://cdn.test/en/seg1.ts";
const THAPCAM_FIXTURE: &str = r#"{
  "success": true,
  "data": {
    "total": 2,
    "matches": [
      {
        "id": "match-uuid-1",
        "info": {
          "id": "match-uuid-1",
          "homeTeamId": "team-home",
          "awayTeamId": "team-away",
          "matchTime": "2027-01-02T19:30:00+07:00"
        },
        "livestreams": {
          "available": false,
          "links": [
            {"liveId": 1001, "commentatorSource": "VSC", "commentator": "Luu Bang", "linkHls": "https://cdn.test/vsc-signed.m3u8?token=SECRET1", "url": "https://cdn.test/vsc.m3u8"},
            {"liveId": 1002, "commentatorSource": "SAOKE", "commentator": "Chill Dân", "linkHls": "https://cdn.test/saoke-signed.m3u8?token=SECRET2", "url": "https://cdn.test/saoke.m3u8"},
            {"liveId": 1003, "commentatorSource": "NHADAI", "commentator": "Nhà Đài", "linkHls": "https://cdn.test/nhadai-signed.m3u8?token=SECRET3", "url": "https://cdn.test/nhadai.m3u8"}
          ]
        }
      },
      {
        "id": "match-uuid-other",
        "info": {
          "id": "match-uuid-other",
          "homeTeamId": "team-other-home",
          "awayTeamId": "team-other-away",
          "matchTime": "2027-01-02T19:50:00+07:00"
        },
        "livestreams": {"available": false, "links": []}
      }
    ],
    "relation": {
      "teams": [
        {"id": "team-home", "name": "Brighton Hove Albion", "shortName": "Brighton"},
        {"id": "team-away", "name": "Manchester United", "shortName": "Man Utd"},
        {"id": "team-other-home", "name": "Liverpool", "shortName": "Liverpool"},
        {"id": "team-other-away", "name": "Arsenal", "shortName": "Arsenal"}
      ]
    }
  }
}"#;

const CAKHIA_API_URL: &str =
    "https://seo.alpro-api-service.com/v2/match-streams?match=match-uuid-1&sport=football&b=front-cakhia.example";
const CAKHIA_REAL_JSON: &str = r#"{"sources":[{"kind":"streamer","name":"CRIS","weight":1,"protocol":"hls","streamId":"streamid123","suffix":"","topicId":"x"}]}"#;
const CAKHIA_PROMO_JSON: &str = r#"{"sources":[{"kind":"streamer","name":"BLV Nhà Đài","hls":"https://promo.alpro-api-service.com/promo/x/index.m3u8","flv":"","protocol":"hls","weight":1}]}"#;
const CAKHIA_004_URL: &str = "https://playback.livetl004.com/live/streamid123.m3u8";
const CAKHIA_005_URL: &str = "https://playback.livetl005.com/live/streamid123.m3u8";
const CAKHIA_005_VARIANT_URL: &str = "https://playback.livetl005.com/live/vsc/variant.m3u8";
const CAKHIA_005_SEGMENT_URL: &str = "https://playback.livetl005.com/live/vsc/seg1.ts";

fn master_json_fixture(include_audio: bool) -> String {
    let codecs = if include_audio {
        r#",CODECS="avc1.64002a,mp4a.40.2""#
    } else {
        r#",CODECS="avc1.64002a""#
    };
    format!(
        "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,FRAME-RATE=59.940{codecs}\nvsc/variant.m3u8\n"
    )
}

fn media_fixture(segment: &str) -> String {
    format!("#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\n{segment}\n")
}

fn base_routes(vsc_master: String, vsc_segment: &str) -> Vec<(String, Reply)> {
    vec![
        (THAPCAM_REDIRECT_URL.to_string(), Reply::Redirect(format!("{THAPCAM_ORIGIN}/"))),
        (format!("{THAPCAM_ORIGIN}/"), Reply::ok("")),
        (THAPCAM_FINGERPRINT_URL.to_string(), Reply::ok(THAPCAM_EMPTY_JSON)),
        (THAPCAM_TODAY_URL.to_string(), Reply::ok(THAPCAM_FIXTURE)),
        (THAPCAM_TOMORROW_URL.to_string(), Reply::ok(THAPCAM_EMPTY_JSON)),
        (VSC_MASTER_URL.to_string(), Reply::ok(vsc_master)),
        (
            "https://cdn.test/vsc/variant.m3u8".to_string(),
            Reply::ok(media_fixture("seg1.ts")),
        ),
        (
            VSC_SEGMENT_URL.to_string(),
            Reply::ok(vsc_segment),
        ),
    ]
}

fn route_table(routes: Vec<(String, Reply)>) -> ScriptedTransport {
    let refs: Vec<(&str, Reply)> = routes
        .iter()
        .map(|(url, reply)| (url.as_str(), reply.clone()))
        .collect();
    ScriptedTransport::new(&refs)
}

fn source_with(
    id: &str,
    name: &str,
    health: Option<&str>,
    language: Option<&str>,
) -> SportsStreamSource {
    SportsStreamSource {
        id: id.to_string(),
        name: name.to_string(),
        provider: "test".to_string(),
        quality_hint: None,
        health: health.map(str::to_string),
        health_reason: None,
        language: language.map(str::to_string),
        link_url: None,
        plan: None,
    }
}

#[test]
fn time_parses_rfc3339_thapcam_offset() {
    assert_eq!(
        time::parse_iso_rfc3339("2027-01-02T19:30:00+07:00"),
        time::parse_iso_utc("2027-01-02T12:30:00Z")
    );
    assert_eq!(
        time::parse_iso_rfc3339("2027-01-02T12:30:00Z"),
        time::parse_iso_utc("2027-01-02T12:30:00Z")
    );
    assert_eq!(
        time::parse_iso_rfc3339("2027-01-02T07:30:00-05:00"),
        time::parse_iso_utc("2027-01-02T12:30:00Z")
    );
    assert!(time::parse_iso_rfc3339("not-a-date").is_none());
}

#[test]
fn sort_prefers_vietnamese_green_then_other_green_orange_red_unknown() {
    let mut list = vec![
        source_with("u", "z-unknown", None, Some("vi")),
        source_with("r", "a-red", Some("red"), Some("vi")),
        source_with("o", "a-orange", Some("orange"), Some("vi")),
        source_with("g-en", "Alpha", Some("green"), Some(LANGUAGE_EN)),
        source_with("g-vi", "Zulu", Some("green"), Some(LANGUAGE_VI)),
        source_with("g-none", "Beta", Some("green"), None),
    ];
    sources::sort_sources(&mut list);
    let ids: Vec<&str> = list.iter().map(|item| item.id.as_str()).collect();
    assert_eq!(ids, vec!["g-vi", "g-en", "g-none", "o", "r", "u"]);
    let vi = serde_json::to_value(&list[0]).unwrap();
    assert_eq!(vi["language"], "vi");
    let none = source_with("x", "X", Some("green"), None);
    let none_json = serde_json::to_value(&none).unwrap();
    assert_eq!(none_json["language"], serde_json::Value::Null);
}

#[test]
fn thapcam_parse_matches_matches_espn_aliases_and_ten_minute_window() {
    let parsed = thapcam::parse_matches_json(THAPCAM_FIXTURE).expect("fixture parses");
    assert_eq!(parsed.len(), 2);
    let target = &parsed[0];
    assert_eq!(target.id, "match-uuid-1");
    assert_eq!(target.home, "Brighton Hove Albion");
    assert_eq!(target.away, "Manchester United");
    assert_eq!(target.kickoff_epoch, time::parse_iso_utc("2027-01-02T12:30:00Z").unwrap());
    assert_eq!(target.links.len(), 3);
    assert!(thapcam::fingerprint_ok(THAPCAM_EMPTY_JSON));
    assert!(!thapcam::fingerprint_ok(CAKHIA_PROMO_JSON));
    assert!(thapcam::parse_matches_json("<html>nope</html>").is_none());

    let kickoff = time::parse_iso_utc("2027-01-02T12:30:00Z").unwrap();
    let matched =
        thapcam::match_for_espn(&parsed, "Brighton & Hove Albion", "Man Utd", kickoff + 300)
            .expect("aliases + 5 min offset match");
    assert_eq!(matched.id, "match-uuid-1");
    assert!(thapcam::match_for_espn(&parsed, "Brighton", "Manchester Utd", kickoff - 600).is_some());
    assert!(thapcam::match_for_espn(&parsed, "Brighton", "Man Utd", kickoff + 660).is_none());
    assert!(thapcam::match_for_espn(&parsed, "Liverpool", "Arsenal", kickoff).is_none());
}

#[tokio::test]
async fn discovery_follows_redirector_caches_ttl_and_invalidates() {
    let cache = DiscoveryCache::new();
    let transport = route_table(base_routes(
        master_json_fixture(true),
        "[0xFF,0xF1,audio]",
    ));
    let now = time::parse_iso_utc("2027-01-02T12:00:00Z").unwrap();
    let origin = discovery::thapcam_origin(&cache, &transport, now, false)
        .await
        .expect("redirector discovery");
    assert_eq!(origin, THAPCAM_ORIGIN);
    assert_eq!(transport.count_for(THAPCAM_REDIRECT_URL), 1);
    assert_eq!(transport.count_for(THAPCAM_FINGERPRINT_URL), 1);

    // Cached within TTL: no network at all.
    let cached = discovery::thapcam_origin(&cache, &transport, now + 60, false)
        .await
        .expect("cached origin");
    assert_eq!(cached, THAPCAM_ORIGIN);
    assert_eq!(transport.count_for(THAPCAM_REDIRECT_URL), 1);

    // Expired after TTL: re-follow redirector.
    let refreshed = discovery::thapcam_origin(
        &cache,
        &transport,
        now + DISCOVERY_CACHE_TTL_SECS + 1,
        false,
    )
    .await
    .expect("refreshed origin");
    assert_eq!(refreshed, THAPCAM_ORIGIN);
    assert_eq!(transport.count_for(THAPCAM_REDIRECT_URL), 2);

    cache.invalidate(thapcam::DISCOVERY_KEY);
    assert!(cache.get(thapcam::DISCOVERY_KEY, now).is_none());
    discovery::thapcam_origin(&cache, &transport, now + 10, false)
        .await
        .expect("refetched after invalidate");
    assert_eq!(transport.count_for(THAPCAM_REDIRECT_URL), 3);
}

#[tokio::test]
async fn thapcam_api_error_invalidates_cache_and_refetches_once() {
    let cache = DiscoveryCache::new();
    let routes = vec![
        (THAPCAM_REDIRECT_URL.to_string(), Reply::Redirect(format!("{THAPCAM_ORIGIN}/"))),
        (format!("{THAPCAM_ORIGIN}/"), Reply::ok("")),
        (THAPCAM_FINGERPRINT_URL.to_string(), Reply::ok(THAPCAM_EMPTY_JSON)),
        (THAPCAM_TODAY_URL.to_string(), Reply::status(500, "boom")),
        (THAPCAM_TOMORROW_URL.to_string(), Reply::ok(THAPCAM_EMPTY_JSON)),
    ];
    let transport = route_table(routes);
    let now = time::parse_iso_utc("2027-01-02T12:00:00Z").unwrap();
    let error = thapcam::fetch_matches(&cache, &transport, now)
        .await
        .expect_err("500 invalidates and fails");
    assert_eq!(error.code, ErrorCode::ProviderFailed);
    assert_eq!(transport.count_for(THAPCAM_REDIRECT_URL), 2);
    assert!(cache.get(thapcam::DISCOVERY_KEY, now).is_none());
    let error_text = error.to_string();
    assert!(!error_text.contains("thapcam.example"));
    assert!(!error_text.contains("SECRET"));
}

#[tokio::test]
async fn thapcam_prefers_vsc_1080p60_skips_nhadai_and_requires_audio_for_green() {
    let parsed = thapcam::parse_matches_json(THAPCAM_FIXTURE).unwrap();
    let matched = &parsed[0];
    let transport = route_table(base_routes(
        master_json_fixture(true),
        "segment-bytes",
    ));
    let result = thapcam::build_sources(&transport, "espn-match-1", matched).await;
    assert_eq!(result.len(), 1, "VSC group chosen; Nhà Đài excluded");
    let source = &result[0];
    assert_eq!(source.name, "VN-Luu Bang");
    assert_eq!(source.provider, "thapcam");
    assert_eq!(source.language.as_deref(), Some("vi"));
    assert_eq!(source.health.as_deref(), Some("green"));
    assert_eq!(source.quality_hint.as_deref(), Some("1080p60"));
    assert!(!source.name.to_lowercase().contains("thapcam"));
    assert!(matches!(
        source.plan,
        Some(SportsSourcePlan::Thapcam { ref match_id, .. }) if match_id == "match-uuid-1"
    ));
    let urls: Vec<String> = transport.calls().into_iter().map(|call| call.url).collect();
    assert!(urls.iter().any(|url| url == VSC_MASTER_URL));
    assert!(!urls.iter().any(|url| url == NHADAI_URL));
    assert!(!urls.iter().any(|url| url == SAOKE_URL));

    // No audio advertised / no ADTS in segment => orange no_audio, never green.
    let silent_transport = route_table(base_routes(
        master_json_fixture(false),
        "plain-bytes",
    ));
    let silent = thapcam::build_sources(&silent_transport, "espn-match-1", matched).await;
    assert_eq!(silent.len(), 1);
    assert_eq!(silent[0].health.as_deref(), Some("orange"));
    assert_eq!(silent[0].health_reason.as_deref(), Some("no_audio"));
}

#[tokio::test]
async fn thapcam_resolve_plan_refetches_fresh_signed_link() {
    let cache = DiscoveryCache::new();
    let now = time::parse_iso_utc("2027-01-02T12:00:00Z").unwrap();
    let transport = route_table(base_routes(master_json_fixture(true), "seg"));
    let plan = SportsSourcePlan::Thapcam {
        match_id: "match-uuid-1".to_string(),
        live_id: Some("1001".to_string()),
        commentator_source: Some("VSC".to_string()),
        commentator: Some("Luu Bang".to_string()),
    };
    let resolved = sources::resolve_plan_fresh_at(&transport, &plan, now, &cache)
        .await
        .expect("fresh signed link");
    assert_eq!(resolved.url, VSC_MASTER_URL);
    assert!(resolved.referer.is_none());
    assert_eq!(transport.count_for(THAPCAM_TODAY_URL), 1);
}

#[test]
fn cakhia_fingerprint_rejects_promo_and_requires_origin_header() {
    let promo = cakhia::parse_streams_json(CAKHIA_PROMO_JSON).expect_err("promo rejected");
    assert_eq!(promo, "fingerprint_mismatch");
    let real = cakhia::parse_streams_json(CAKHIA_REAL_JSON).expect("real streams");
    assert_eq!(real.len(), 1);
    assert_eq!(real[0].name, "CRIS");
    assert_eq!(real[0].stream_id.as_deref(), Some("streamid123"));
    assert!(cakhia::parse_streams_json("{\"sources\":[]}").unwrap().is_empty());

    let request = cakhia::build_streams_request("https://front.example", "match-uuid-1");
    let origin = request
        .headers
        .iter()
        .find(|(name, _)| name.eq_ignore_ascii_case("origin"))
        .map(|(_, value)| value.clone());
    assert!(origin.is_some_and(|value| !value.trim().is_empty()));
    let referer = request
        .headers
        .iter()
        .find(|(name, _)| name.eq_ignore_ascii_case("referer"))
        .map(|(_, value)| value.clone());
    assert!(referer.is_some_and(|value| value.starts_with("https://front.example")));
}

#[tokio::test]
async fn cakhia_fetch_rejects_promo_answer_and_falls_back_to_fallback_origin() {
    let cache = DiscoveryCache::new();
    let now = time::parse_iso_utc("2027-01-02T12:00:00Z").unwrap();
    // Frontend redirector dead -> fallback origin still gives a non-empty Origin.
    let transport = ScriptedTransport::new(&[(
        CAKHIA_API_URL.replace("front-cakhia.example", "cakhia.example").as_str(),
        Reply::ok(CAKHIA_PROMO_JSON),
    )]);
    let error = cakhia::fetch_streams_with_discovery(&transport, now, &cache, "match-uuid-1")
        .await
        .expect_err("promo must be rejected");
    assert_eq!(error.code, ErrorCode::ProviderFailed);
    assert!(error.detail.contains("fingerprint_mismatch"));
    let calls = transport.calls();
    let api_call = calls
        .iter()
        .find(|call| call.url.starts_with(discovery::CAKHIA_API_BASE))
        .expect("API called");
    assert!(api_call.header("Origin").is_some_and(|v| !v.is_empty()));
}

#[tokio::test]
async fn cakhia_tries_004_then_005_with_referer_and_audio_probe() {
    let routes = vec![
        (CAKHIA_004_URL.to_string(), Reply::status(403, "forbidden")),
        (
            CAKHIA_005_URL.to_string(),
            Reply::ok(master_json_fixture(true)),
        ),
        (
            CAKHIA_005_VARIANT_URL.to_string(),
            Reply::ok(media_fixture("seg1.ts")),
        ),
        (
            CAKHIA_005_SEGMENT_URL.to_string(),
            Reply::ok("segment"),
        ),
    ];
    let transport = route_table(routes);
    let streams = cakhia::parse_streams_json(CAKHIA_REAL_JSON).unwrap();
    let result =
        cakhia::probe_streams(&transport, "espn-match-1", &streams, "https://front.example").await;
    assert_eq!(result.len(), 1);
    let source = &result[0];
    assert_eq!(source.name, "VN-CRIS");
    assert_eq!(source.language.as_deref(), Some("vi"));
    assert_eq!(source.health.as_deref(), Some("green"));
    assert!(!source.name.to_lowercase().contains("cakhia"));
    match &source.plan {
        Some(SportsSourcePlan::Cakhia {
            stream_id,
            referer,
            ..
        }) => {
            assert_eq!(stream_id, "streamid123");
            assert!(!referer.is_empty());
        }
        other => panic!("unexpected plan: {other:?}"),
    }
    let calls = transport.calls();
    let first_cdn = calls
        .iter()
        .position(|call| call.url == CAKHIA_004_URL)
        .expect("004 tried");
    let second_cdn = calls
        .iter()
        .position(|call| call.url == CAKHIA_005_URL)
        .expect("005 tried");
    assert!(first_cdn < second_cdn, "004 must be probed before 005");
    for call in calls.iter().filter(|call| {
        call.url.contains("playback.livetl")
    }) {
        assert!(
            call.header("Referer").is_some_and(|value| !value.is_empty()),
            "missing Referer on {}",
            call.url
        );
    }
    // Variant and segment probe requests also carry Referer.
    for url in [CAKHIA_005_VARIANT_URL, CAKHIA_005_SEGMENT_URL] {
        let call = calls
            .iter()
            .find(|call| call.url == url)
            .expect("variant/segment probed");
        assert!(call.header("Referer").is_some_and(|value| !value.is_empty()));
    }
}

#[tokio::test]
async fn cakhia_resolve_plan_tries_004_then_005_with_referer() {
    let routes = vec![
        (CAKHIA_004_URL.to_string(), Reply::status(404, "no")),
        (
            CAKHIA_005_URL.to_string(),
            Reply::ok("#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nseg.ts\n"),
        ),
    ];
    let transport = route_table(routes);
    let plan = SportsSourcePlan::Cakhia {
        stream_id: "streamid123".to_string(),
        suffix: String::new(),
        referer: "https://front.example/".to_string(),
    };
    let cache = DiscoveryCache::new();
    let now = time::parse_iso_utc("2027-01-02T12:00:00Z").unwrap();
    let resolved = sources::resolve_plan_fresh_at(&transport, &plan, now, &cache)
        .await
        .expect("005 fallback");
    assert_eq!(resolved.url, CAKHIA_005_URL);
    assert_eq!(resolved.referer.as_deref(), Some("https://front.example/"));
    let calls = transport.calls();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[0].url, CAKHIA_004_URL);
    assert_eq!(calls[1].url, CAKHIA_005_URL);
    assert!(calls.iter().all(|call| {
        call.header("Referer")
            .is_some_and(|value| value == "https://front.example/")
    }));
}

#[tokio::test]
async fn list_sources_puts_matched_vietnamese_source_first_and_keeps_english() {
    let cache = DiscoveryCache::new();
    let now = time::parse_iso_utc("2027-01-02T12:00:00Z").unwrap();
    let page_url = "https://footybite.gd/Brighton-vs-Man-Utd/12345";
    let page_html = r#"<div class="fb-stream-row">
        <input type="hidden" value="https://cdn.test/en/master.m3u8" id="linkk1">
        <span class="fb-m-tag channel">Sky Sports</span>
    </div>"#;
    let mut routes = base_routes(master_json_fixture(true), "seg");
    routes.push((page_url.to_string(), Reply::ok(page_html)));
    routes.push((
        ENGLISH_MASTER_URL.to_string(),
        Reply::ok(
            "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,CODECS=\"avc1.64002a,mp4a.40.2\"\nvariant.m3u8\n",
        ),
    ));
    routes.push((
        ENGLISH_VARIANT_URL.to_string(),
        Reply::ok(media_fixture("seg1.ts")),
    ));
    routes.push((ENGLISH_SEGMENT_URL.to_string(), Reply::ok("seg")));
    let transport = route_table(routes);
    let info = SportsMatchInfo {
        home_team: "Brighton & Hove Albion".to_string(),
        away_team: "Man Utd".to_string(),
        kickoff_epoch: time::parse_iso_utc("2027-01-02T12:30:00Z").unwrap(),
    };
    let result = sources::list_sources_full(
        &transport,
        now,
        "espn-match-1",
        Some(page_url),
        Some(&info),
        &cache,
    )
    .await
    .expect("sources");
    assert_eq!(result.state, "available");
    let names: Vec<&str> = result.sources.iter().map(|s| s.name.as_str()).collect();
    assert_eq!(names, vec!["VN-Luu Bang", "Sky Sports"]);
    assert_eq!(result.sources[0].language.as_deref(), Some("vi"));
    assert_eq!(result.sources[1].language.as_deref(), Some("en"));
    assert_eq!(result.sources[0].health.as_deref(), Some("green"));
    let json = serde_json::to_string(&result).unwrap();
    assert!(!json.contains("SECRET"));
    assert!(!json.contains("cdn.test"));
    for source in &result.sources {
        let lower = source.name.to_lowercase();
        assert!(!lower.contains("thapcam"));
        assert!(!lower.contains("cakhia"));
    }
}

#[tokio::test]
async fn unmatched_espn_match_hides_vietnamese_sources_and_keeps_english() {
    let cache = DiscoveryCache::new();
    let now = time::parse_iso_utc("2027-01-02T12:00:00Z").unwrap();
    let page_url = "https://footybite.gd/Other-Match/12345";
    let page_html = r#"<div class="fb-stream-row">
        <input type="hidden" value="https://cdn.test/en/master.m3u8" id="linkk1">
        <span class="fb-m-tag channel">Sky Sports</span>
    </div>"#;
    let mut routes = base_routes(master_json_fixture(true), "seg");
    routes.push((page_url.to_string(), Reply::ok(page_html)));
    routes.push((
        ENGLISH_MASTER_URL.to_string(),
        Reply::ok(
            "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,CODECS=\"avc1.64002a,mp4a.40.2\"\nvariant.m3u8\n",
        ),
    ));
    routes.push((
        ENGLISH_VARIANT_URL.to_string(),
        Reply::ok(media_fixture("seg1.ts")),
    ));
    routes.push((ENGLISH_SEGMENT_URL.to_string(), Reply::ok("seg")));
    let transport = route_table(routes);
    let info = SportsMatchInfo {
        home_team: "Liverpool".to_string(),
        away_team: "Arsenal".to_string(),
        kickoff_epoch: time::parse_iso_utc("2027-01-02T12:30:00Z").unwrap(),
    };
    let result = sources::list_sources_full(
        &transport,
        now,
        "espn-match-2",
        Some(page_url),
        Some(&info),
        &cache,
    )
    .await
    .expect("sources");
    let names: Vec<&str> = result.sources.iter().map(|s| s.name.as_str()).collect();
    assert_eq!(names, vec!["Sky Sports"]);
    assert!(result.sources.iter().all(|s| s.language.as_deref() == Some("en")));
}

#[tokio::test]
async fn thapcam_failure_falls_back_to_cakhia_with_same_uuid_and_vn_name() {
    let cache = DiscoveryCache::new();
    let now = time::parse_iso_utc("2027-01-02T12:00:00Z").unwrap();
    let routes = vec![
        (THAPCAM_REDIRECT_URL.to_string(), Reply::Redirect(format!("{THAPCAM_ORIGIN}/"))),
        (format!("{THAPCAM_ORIGIN}/"), Reply::ok("")),
        (THAPCAM_FINGERPRINT_URL.to_string(), Reply::ok(THAPCAM_EMPTY_JSON)),
        (THAPCAM_TODAY_URL.to_string(), Reply::ok(THAPCAM_FIXTURE)),
        (THAPCAM_TOMORROW_URL.to_string(), Reply::ok(THAPCAM_EMPTY_JSON)),
        // Thapcam signed links are dead.
        (VSC_MASTER_URL.to_string(), Reply::status(403, "expired")),
        (SAOKE_URL.to_string(), Reply::status(403, "expired")),
        // Cakhia frontend redirector + API + CDN.
        (
            discovery::CAKHIA_FRONTEND_REDIRECTOR_URL.to_string(),
            Reply::Redirect("https://front-cakhia.example/".to_string()),
        ),
        (
            "https://front-cakhia.example/".to_string(),
            Reply::ok(""),
        ),
        (CAKHIA_API_URL.to_string(), Reply::ok(CAKHIA_REAL_JSON)),
        (CAKHIA_004_URL.to_string(), Reply::status(403, "forbidden")),
        (CAKHIA_005_URL.to_string(), Reply::ok(master_json_fixture(true))),
        (
            CAKHIA_005_VARIANT_URL.to_string(),
            Reply::ok(media_fixture("seg1.ts")),
        ),
        (CAKHIA_005_SEGMENT_URL.to_string(), Reply::ok("segment")),
    ];
    let transport = route_table(routes);
    let info = SportsMatchInfo {
        home_team: "Brighton & Hove Albion".to_string(),
        away_team: "Man Utd".to_string(),
        kickoff_epoch: time::parse_iso_utc("2027-01-02T12:30:00Z").unwrap(),
    };
    let result = sources::list_sources_full(
        &transport,
        now,
        "espn-match-3",
        None,
        Some(&info),
        &cache,
    )
    .await
    .expect("sources with cakhia fallback");
    let top = &result.sources[0];
    assert_eq!(top.provider, "cakhia");
    assert_eq!(top.name, "VN-CRIS");
    assert_eq!(top.language.as_deref(), Some("vi"));
    assert_eq!(top.health.as_deref(), Some("green"));
    assert!(!top.name.to_lowercase().contains("cakhia"));
    assert!(!top.name.to_lowercase().contains("thapcam"));
    assert!(result
        .sources
        .iter()
        .any(|s| s.provider == "thapcam" && s.health.as_deref() == Some("red")));
    let api_call = transport
        .calls()
        .into_iter()
        .find(|call| call.url == CAKHIA_API_URL)
        .expect("cakhia API called with Thapcam UUID");
    assert!(api_call.url.contains("match=match-uuid-1"));
}

#[tokio::test]
async fn thapcam_discovery_transport_error_fails_without_leaking_urls() {
    let cache = DiscoveryCache::new();
    let now = time::parse_iso_utc("2027-01-02T12:00:00Z").unwrap();
    let transport = ScriptedTransport::new(&[(
        THAPCAM_REDIRECT_URL,
        Reply::Err(TransportErrorKind::Timeout),
    )]);
    let error = thapcam::fetch_matches(&cache, &transport, now)
        .await
        .expect_err("timeout must fail cleanly");
    assert_eq!(error.code, ErrorCode::ProviderFailed);
    let text = error.to_string();
    assert!(!text.contains("thapcam.now"));
    assert!(!text.contains("http"));
}

#[test]
fn fallback_provider_names_never_contain_web_names() {
    assert_eq!(thapcam::vn_source_name("Luu Bang"), "VN-Luu Bang");
    assert_eq!(thapcam::vn_source_name("BLV Siêu Phẩm"), "VN-Siêu Phẩm");
    assert_eq!(thapcam::vn_source_name("  "), "VN-BLV");
    let name = thapcam::vn_source_name("GaVang");
    assert!(!name.to_lowercase().contains("thapcam"));
    assert!(!name.to_lowercase().contains("cakhia"));
}

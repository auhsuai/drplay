//! Offline tests for the sports data layer (plus `#[ignore]` live tests).
//!
//! Fixtures under `tests/fixtures/` were captured live on 2026-12-29
//! (15:10-16:30 UTC) from ESPN scoreboard, footybite.gd and the Livescore
//! public API. `espn_halftime_sample.json` / `espn_live_sample.json` reuse a
//! real EPL event and only rewrite the status object to the documented ESPN
//! halftime / in-progress schema (no match in scope was live during capture).

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use super::client::{
    self, HttpRequest, HttpResponse, SportsTransport, TransportError, TransportErrorKind,
};
use super::commands::{build_list_result, list_matches_with, ListCache, LIST_CACHE_TTL};
use super::error::{ErrorCode, SportsError};
use super::health::{self, classify_probe, parse_playlist, HlsProbe};
use super::league;
use super::merge;
use super::providers::{espn, footybite, livescore};
use super::sources;
use super::time;
use super::types::{
    ProviderMatch, SportsHealth, SportsListResult, SportsMatch, SportsMatchSources,
    SportsStreamSource, SOURCE_ESPN, SOURCE_FOOTYBITE, SOURCE_LIVESCORE,
};

const ESPN_EPL: &str = include_str!("tests/fixtures/espn_epl_20261229.json");
const ESPN_EPL_FINISHED: &str = include_str!("tests/fixtures/espn_epl_finished_20261229.json");
const ESPN_UCL: &str = include_str!("tests/fixtures/espn_ucl_20270120.json");
const ESPN_COPA: &str = include_str!("tests/fixtures/espn_copa_del_rey.json");
const ESPN_HALFTIME: &str = include_str!("tests/fixtures/espn_halftime_sample.json");
const ESPN_LIVE: &str = include_str!("tests/fixtures/espn_live_sample.json");
const ESPN_FINISHED: &str = include_str!("tests/fixtures/espn_finished_sample.json");
const ESPN_BIG_MATCH: &str = include_str!("tests/fixtures/espn_big_match_headline.json");
const ESPN_COPPA_PENALTY: &str = include_str!("tests/fixtures/espn_coppa_penalty.json");
const ESPN_DFB_AET: &str = include_str!("tests/fixtures/espn_dfb_aet.json");
const ESPN_LEAGUE_CUP_LEG2: &str = include_str!("tests/fixtures/espn_league_cup_leg2.json");
const ESPN_NATIONAL_FRIENDLY: &str =
    include_str!("tests/fixtures/espn_national_friendly_20261115.json");
const FB_LIVE_ROWS: &str = include_str!("tests/fixtures/footybite_match_live_rows.html");
const MIRROR_KINGDOME: &str = include_str!("tests/fixtures/mirror_kingdome_iframe.html");
const ESPN_ONDAYS_EPL: &str = include_str!("tests/fixtures/espn_ondays_epl.json");
const ESPN_ONDAYS_UCL: &str = include_str!("tests/fixtures/espn_ondays_ucl.json");
const ESPN_ONDAYS_DFB: &str = include_str!("tests/fixtures/espn_ondays_dfb.json");
const FB_HOME: &str = include_str!("tests/fixtures/footybite_home.html");
const FB_TOMORROW: &str = include_str!("tests/fixtures/footybite_tomorrow.html");
const FB_FA_CUP: &str = include_str!("tests/fixtures/footybite_fa_cup.html");
const FB_LIGUE1: &str = include_str!("tests/fixtures/footybite_ligue1.html");
const FB_PRELIVE: &str = include_str!("tests/fixtures/footybite_match_prelive.html");
const LS_TODAY: &str = include_str!("tests/fixtures/livescore_20261229.json");
const LS_JAN5: &str = include_str!("tests/fixtures/livescore_20270105.json");

const TOTTENHAM_KICKOFF_ISO: &str = "2026-12-29T19:30:00Z";
const TOTTENHAM_KICKOFF: i64 = 1_798_572_600;

fn ts(iso: &str) -> i64 {
    time::parse_iso_utc(iso).expect("test iso timestamp")
}

fn pm(
    source: &'static str,
    league_key: &'static str,
    home: &str,
    away: &str,
    kickoff_epoch: i64,
    status: &str,
) -> ProviderMatch {
    ProviderMatch {
        source,
        league_key,
        home: home.to_string(),
        away: away.to_string(),
        home_team_id: None,
        home_team_abbr: None,
        home_team_logo: None,
        home_team_kind: None,
        away_team_id: None,
        away_team_abbr: None,
        away_team_logo: None,
        away_team_kind: None,
        kickoff_epoch,
        status: status.to_string(),
        clock: None,
        period: None,
        score_home: None,
        score_away: None,
        penalty_home: None,
        penalty_away: None,
        phase: None,
        aggregate_home: None,
        aggregate_away: None,
        leg_label: None,
        footybite_url: None,
        headline: None,
    }
}

#[derive(Clone)]
enum Reply {
    Ok(u16, String),
    Err(TransportErrorKind),
}

struct ScriptedTransport {
    routes: HashMap<String, Reply>,
    calls: Mutex<Vec<String>>,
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

    fn call_count(&self) -> usize {
        self.calls.lock().expect("calls lock").len()
    }

    fn called_urls(&self) -> Vec<String> {
        self.calls.lock().expect("calls lock").clone()
    }
}

impl SportsTransport for ScriptedTransport {
    fn send(
        &self,
        req: HttpRequest,
    ) -> Pin<Box<dyn Future<Output = Result<HttpResponse, TransportError>> + Send + '_>> {
        Box::pin(async move {
            self.calls.lock().expect("calls lock").push(req.url.clone());
            match self.routes.get(&req.url) {
                Some(Reply::Ok(status, body)) => Ok(HttpResponse {
                    status: *status,
                    body: body.clone().into_bytes(),
                    headers: Vec::new(),
                    final_url: Some(req.url),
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

// ---------------------------------------------------------------------------
// Time helpers
// ---------------------------------------------------------------------------

#[test]
fn civil_round_trip_and_weekday() {
    assert_eq!(time::days_from_civil(1970, 1, 1), 0);
    assert_eq!(time::weekday_from_days(0), 4); // Thursday (0 = Sunday)
    let days = time::days_from_civil(2026, 12, 29);
    assert_eq!(time::civil_from_days(days), (2026, 12, 29));
    assert_eq!(time::weekday_from_days(days), 2); // Tuesday
    assert_eq!(
        time::civil_from_days(time::days_from_civil(2024, 2, 29)),
        (2024, 2, 29)
    );
}

#[test]
fn utc_iso_and_tottenham_sttime_match() {
    assert_eq!(TOTTENHAM_KICKOFF, 1_798_572_600);
    assert_eq!(ts(TOTTENHAM_KICKOFF_ISO), TOTTENHAM_KICKOFF);
    assert_eq!(ts("2026-12-29T19:30Z"), TOTTENHAM_KICKOFF);
    assert_eq!(
        time::format_iso_utc(TOTTENHAM_KICKOFF),
        TOTTENHAM_KICKOFF_ISO
    );
    assert_eq!(time::format_compact_date(TOTTENHAM_KICKOFF), "20261229");
    assert_eq!(time::format_date_utc(TOTTENHAM_KICKOFF), "2026-12-29");
    assert_eq!(time::parse_iso_utc("not-a-date"), None);
}

#[test]
fn uk_local_time_respects_dst() {
    assert_eq!(
        time::parse_uk_local_to_utc("2026-12-29", "19:30"),
        Some(TOTTENHAM_KICKOFF)
    );
    // August is BST (UTC+1): 15:00 UK == 14:00 UTC.
    assert_eq!(
        time::parse_uk_local_to_utc("2026-08-16", "15:00"),
        time::parse_iso_utc("2026-08-16T14:00:00Z")
    );
    // October after the last Sunday is GMT again.
    assert_eq!(
        time::parse_uk_local_to_utc("2026-10-25", "15:00"),
        time::parse_iso_utc("2026-10-25T15:00:00Z")
    );
}

#[test]
fn parse_esd_utc_and_compact_date() {
    assert_eq!(
        time::parse_esd_utc("20261229193000"),
        Some(TOTTENHAM_KICKOFF)
    );
    assert_eq!(time::parse_esd_utc("2027"), None);
    assert_eq!(
        time::parse_compact_date("20270120"),
        Some(time::days_from_civil(2027, 1, 20) * 86_400)
    );
}

// ---------------------------------------------------------------------------
// League registry
// ---------------------------------------------------------------------------

#[test]
fn registry_core_six_league_metadata() {
    let epl = league::find_by_key("epl").expect("epl");
    assert_eq!(epl.name, "Premier League");
    assert_eq!(epl.country_code, Some("gb-eng"));
    assert_eq!(epl.competition_key, None);
    assert_eq!(epl.espn_code, "eng.1");
    for (key, name, code, country) in [
        ("laliga", "La Liga", "esp.1", "es"),
        ("bundesliga", "Bundesliga", "ger.1", "de"),
        ("seriea", "Serie A", "ita.1", "it"),
    ] {
        let def = league::find_by_key(key).expect(key);
        assert_eq!(def.name, name);
        assert_eq!(def.country_code, Some(country));
        assert_eq!(def.competition_key, None);
        assert_eq!(def.espn_code, code);
    }
    let ucl = league::find_by_key("ucl").expect("ucl");
    assert_eq!(ucl.name, "Champions League");
    assert_eq!(ucl.country_code, None);
    assert_eq!(ucl.competition_key, Some("ucl"));
    assert_eq!(ucl.espn_code, "uefa.champions");
    let uel = league::find_by_key("uel").expect("uel");
    assert_eq!(uel.name, "Europa League");
    assert_eq!(uel.country_code, None);
    assert_eq!(uel.competition_key, Some("uel"));
    assert_eq!(uel.espn_code, "uefa.europa");
    assert!(league::find_by_key("nope").is_none());
}

#[test]
fn registry_extended_cups_and_internationals() {
    let cups = [
        ("fa_cup", "gb-eng", "eng.fa", "cup"),
        ("efl_cup", "gb-eng", "eng.league_cup", "cup"),
        ("community_shield", "gb-eng", "eng.charity", "super_cup"),
        ("efl_trophy", "gb-eng", "eng.trophy", "cup"),
        ("coppa_italia", "it", "ita.coppa_italia", "cup"),
        ("supercoppa_italiana", "it", "ita.super_cup", "super_cup"),
        ("dfb_pokal", "de", "ger.dfb_pokal", "cup"),
        ("dfl_supercup", "de", "ger.super_cup", "super_cup"),
        ("copa_del_rey", "es", "esp.copa_del_rey", "cup"),
        ("supercopa_espana", "es", "esp.super_cup", "super_cup"),
        ("ligue1", "fr", "fra.1", "league"),
        ("coupe_de_france", "fr", "fra.coupe_de_france", "cup"),
        ("trophee_des_champions", "fr", "fra.super_cup", "super_cup"),
        ("uecl", "", "uefa.europa.conf", "uecl"),
        ("uefa_super_cup", "", "uefa.super_cup", "super_cup"),
        ("fifa_cwc", "", "fifa.cwc", "club_world_cup"),
        (
            "fifa_intercontinental",
            "",
            "fifa.intercontinental_cup",
            "intercontinental_cup",
        ),
        ("world_cup", "", "fifa.world", "national_team"),
        ("euro", "", "uefa.euro", "national_team"),
        ("nations_league", "", "uefa.nations", "national_team"),
        ("copa_america", "", "conmebol.america", "national_team"),
        ("afcon", "", "caf.nations", "national_team"),
        ("asian_cup", "", "afc.asian.cup", "national_team"),
        ("wc_qual_uefa", "", "fifa.worldq.uefa", "qualifier"),
        ("wc_qual_conmebol", "", "fifa.worldq.conmebol", "qualifier"),
        ("wc_qual_concacaf", "", "fifa.worldq.concacaf", "qualifier"),
        ("wc_qual_afc", "", "fifa.worldq.afc", "qualifier"),
        ("wc_qual_caf", "", "fifa.worldq.caf", "qualifier"),
        ("wc_qual_ofc", "", "fifa.worldq.ofc", "qualifier"),
        ("euro_qual", "", "uefa.euroq", "qualifier"),
        ("afcon_qual", "", "caf.nations_qual", "qualifier"),
        ("asian_cup_qual", "", "afc.cupq", "qualifier"),
        ("intl_friendly", "", "fifa.friendly", "friendly"),
    ];
    for (key, country, espn_code, kind) in cups {
        let def = league::find_by_key(key).unwrap_or_else(|| panic!("missing {key}"));
        assert_eq!(def.espn_code, espn_code, "{key}");
        assert_eq!(def.competition_type.as_str(), kind, "{key}");
        if country.is_empty() {
            assert_eq!(def.country_code, None, "{key}");
            let expected_key = match key {
                "wc_qual_uefa" | "wc_qual_conmebol" | "wc_qual_concacaf" | "wc_qual_afc"
                | "wc_qual_caf" | "wc_qual_ofc" => "world_cup_qualifiers",
                "euro_qual" => "euro_qualifiers",
                "afcon_qual" => "afcon_qualifiers",
                "asian_cup_qual" => "asian_cup_qualifiers",
                "intl_friendly" => "international_friendlies",
                other => other,
            };
            assert_eq!(def.competition_key, Some(expected_key), "{key}");
        } else {
            assert_eq!(def.country_code, Some(country), "{key}");
            assert_eq!(def.competition_key, None, "{key}");
        }
    }
    assert_eq!(
        league::find_by_label("FA CUP").map(|l| l.key),
        Some("fa_cup")
    );
    assert_eq!(
        league::find_by_label("Ligue 1").map(|l| l.key),
        Some("ligue1")
    );
    assert_eq!(
        league::find_by_label("Premier League").map(|l| l.key),
        Some("epl")
    );
    assert!(league::find_by_label("England Championship").is_none());
    assert_eq!(
        league::find_by_label("Copa América").map(|l| l.key),
        Some("copa_america")
    );
    assert_eq!(
        league::find_by_espn_code("fra.1").map(|l| l.key),
        Some("ligue1")
    );
}

#[test]
fn livescore_stage_mapping_filters_other_leagues() {
    let cases: &[(&str, &str, &str, Option<&str>)] = &[
        ("Premier League", "England", "Premier League", Some("epl")),
        ("Premier League", "Egypt", "", None),
        ("Championship", "England", "", None),
        ("FA Cup: Round 3", "England", "", Some("fa_cup")),
        ("EFL Cup: Semi-Finals", "England", "", Some("efl_cup")),
        (
            "Coppa Italia: Round of 16",
            "Italy",
            "",
            Some("coppa_italia"),
        ),
        (
            "Copa del Rey: Round of 16",
            "Spain",
            "",
            Some("copa_del_rey"),
        ),
        (
            "EFL Trophy: Knockout Stage",
            "England",
            "",
            Some("efl_trophy"),
        ),
        ("League Stage", "Champions League", "", Some("ucl")),
        ("League Stage", "Europa League", "", Some("uel")),
        ("League Stage", "Conference League", "", Some("uecl")),
        ("Bundesliga", "Germany", "", Some("bundesliga")),
        ("LaLiga", "Spain", "", Some("laliga")),
        ("Serie A", "Italy", "", Some("seriea")),
        ("Ligue 1", "France", "", Some("ligue1")),
        ("FA Women’s Super League", "England", "", None),
    ];
    for (stage, country, comp, expected) in cases {
        let got = league::match_livescore(stage, country, Some(comp)).map(|l| l.key);
        assert_eq!(got, *expected, "{stage} / {country} / {comp}");
    }
    assert_eq!(
        league::match_livescore("League Stage", "Champions League", None).map(|l| l.key),
        Some("ucl")
    );
}

// ---------------------------------------------------------------------------
// ESPN parsing
// ---------------------------------------------------------------------------

#[test]
fn espn_parse_epl_fixture_returns_three_utc_upcoming_matches() {
    let def = league::find_by_key("epl").unwrap();
    let matches = espn::parse_scoreboard(ESPN_EPL.as_bytes(), def);
    assert_eq!(matches.len(), 3);
    let spurs = matches
        .iter()
        .find(|m| m.home == "Tottenham Hotspur")
        .expect("spurs");
    assert_eq!(spurs.away, "Brighton & Hove Albion");
    assert_eq!(spurs.kickoff_epoch, TOTTENHAM_KICKOFF);
    assert_eq!(spurs.status, "upcoming");
    assert_eq!(spurs.clock, None);
    assert_eq!(spurs.score_home, None);
    assert_eq!(spurs.score_away, None);
    assert_eq!(spurs.league_key, "epl");
    assert_eq!(spurs.source, SOURCE_ESPN);
    let city = matches
        .iter()
        .find(|m| m.home == "Everton")
        .expect("everton");
    assert_eq!(city.away, "Manchester City");
    assert_eq!(
        time::format_iso_utc(city.kickoff_epoch),
        "2026-12-29T20:15:00Z"
    );
    assert_eq!(
        espn::parse_scoreboard(
            ESPN_COPA.as_bytes(),
            league::find_by_key("copa_del_rey").unwrap()
        )
        .len(),
        1
    );
    let empty = espn::parse_scoreboard(b"{\"events\":[]}", def);
    assert!(empty.is_empty());
    assert!(espn::parse_scoreboard(b"not json", def).is_empty());
}

#[test]
fn espn_parse_halftime_marks_halftime_with_clock_and_period() {
    let def = league::find_by_key("epl").unwrap();
    let matches = espn::parse_scoreboard(ESPN_HALFTIME.as_bytes(), def);
    assert_eq!(matches.len(), 1);
    let m = &matches[0];
    assert_eq!(m.status, "halftime");
    assert_eq!(m.phase.as_deref(), Some("halftime"));
    assert_eq!(m.clock.as_deref(), Some("45'+2'"));
    assert_eq!(m.period, Some(1));
    assert_eq!(m.score_home, Some(1));
    assert_eq!(m.score_away, Some(0));
}

#[test]
fn espn_parse_live_second_half_clock_and_scores() {
    let def = league::find_by_key("epl").unwrap();
    let matches = espn::parse_scoreboard(ESPN_LIVE.as_bytes(), def);
    assert_eq!(matches.len(), 1);
    let m = &matches[0];
    assert_eq!(m.status, "live");
    assert_eq!(m.clock.as_deref(), Some("67'"));
    assert_eq!(m.period, Some(2));
    assert_eq!(m.score_home, Some(1));
    assert_eq!(m.score_away, Some(1));
}

#[test]
fn espn_parse_finished_event_maps_to_finished_with_scores() {
    let def = league::find_by_key("ucl").unwrap();
    let matches = espn::parse_scoreboard(ESPN_FINISHED.as_bytes(), def);
    assert_eq!(matches.len(), 1);
    let m = &matches[0];
    assert_eq!(m.status, "finished");
    assert_eq!(m.clock, None);
    assert_eq!(m.score_home, Some(0));
    assert_eq!(m.score_away, Some(0));
    assert_eq!(m.home, "Real Betis");
    assert_eq!(m.away, "Como");
}

#[test]
fn espn_parse_finished_epl_fixture_keeps_real_lookback_results() {
    let def = league::find_by_key("epl").unwrap();
    let mut parsed = espn::parse_scoreboard(ESPN_EPL_FINISHED.as_bytes(), def);
    assert_eq!(parsed.len(), 3);
    for item in &parsed {
        assert_eq!(item.status, "finished");
    }
    let hull = parsed
        .iter()
        .find(|m| m.home == "Hull City")
        .expect("Hull City");
    assert_eq!(hull.away, "Leeds United");
    assert_eq!((hull.score_home, hull.score_away), (Some(0), Some(5)));
    let spurs = parsed
        .iter()
        .find(|m| m.home == "Tottenham Hotspur")
        .expect("Tottenham Hotspur");
    assert_eq!(spurs.away, "Brighton & Hove Albion");
    assert_eq!((spurs.score_home, spurs.score_away), (Some(1), Some(1)));
    let everton = parsed
        .iter()
        .find(|m| m.home == "Everton")
        .expect("Everton");
    assert_eq!(everton.away, "Manchester City");
    assert_eq!((everton.score_home, everton.score_away), (Some(0), Some(0)));

    // At 03:51 UTC the next day (10:51 Asia/Saigon) all three are 7.6-8.4h
    // past kickoff and must survive the lookback window.
    let now = ts("2026-12-30T03:51:00Z");
    let merged = merge::merge_matches(std::mem::take(&mut parsed), now);
    assert_eq!(merged.len(), 3);
    for item in &merged {
        assert_eq!(item.status, "finished");
        assert!(item.estimated_ended_at_utc.is_some());
    }
    let by_home = |home: &str| {
        merged
            .iter()
            .find(|m| m.home_team == home)
            .expect("merged home team")
    };
    assert_eq!(by_home("Hull City").id, "b16dc9fb716c9643");
    assert_eq!(by_home("Tottenham Hotspur").id, "98ade479f5df72b7");
    assert_eq!(by_home("Everton").id, "706c056d38d1f9a5");
    assert_eq!(
        (
            by_home("Hull City").score_home,
            by_home("Hull City").score_away
        ),
        (Some(0), Some(5))
    );
}

#[test]
fn espn_parse_cancelled_and_postponed_events_are_skipped() {
    let mut root: serde_json::Value = serde_json::from_str(ESPN_EPL).unwrap();
    let events = root["events"].as_array_mut().unwrap();
    events[0]["competitions"][0]["status"]["type"]["name"] =
        serde_json::Value::String("STATUS_CANCELED".to_string());
    events[1]["competitions"][0]["status"]["type"]["name"] =
        serde_json::Value::String("STATUS_POSTPONED".to_string());
    let body = serde_json::to_vec(&root).unwrap();
    let matches = espn::parse_scoreboard(&body, league::find_by_key("epl").unwrap());
    assert_eq!(matches.len(), 1);
    assert_eq!(matches[0].home, "Everton");
    assert_eq!(matches[0].away, "Manchester City");
}

#[test]
fn espn_parse_ucl_next_matchday_fixture() {
    let def = league::find_by_key("ucl").unwrap();
    let matches = espn::parse_scoreboard(ESPN_UCL.as_bytes(), def);
    assert_eq!(matches.len(), 2);
    assert_eq!(
        time::format_iso_utc(matches[0].kickoff_epoch),
        "2027-01-20T17:45:00Z"
    );
    assert_eq!(matches[0].status, "upcoming");
    assert_eq!(matches[0].home, "Fenerbahce");
    assert_eq!(matches[0].away, "Villarreal");
}

#[test]
fn espn_parse_headline_from_source_only_when_present() {
    let def = league::find_by_key("ucl").unwrap();
    let matches = espn::parse_scoreboard(ESPN_BIG_MATCH.as_bytes(), def);
    assert_eq!(matches.len(), 1);
    assert_eq!(
        matches[0].headline.as_deref(),
        Some("Real Madrid edge Arsenal 4-2 after wild first half to secure UCL Round of 16 spot")
    );
    let epl = espn::parse_scoreboard(ESPN_EPL.as_bytes(), league::find_by_key("epl").unwrap());
    assert!(epl.iter().all(|m| m.headline.is_none()));
}

#[test]
fn espn_ondays_dates_and_target_selection() {
    let epl_dates = espn::extract_ondays_dates(ESPN_ONDAYS_EPL.as_bytes());
    let today = time::days_from_civil(2026, 12, 29) * 86_400;
    let picked = espn::select_target_dates(&epl_dates, today, 7);
    let picked_dates: Vec<String> = picked.iter().map(|d| time::format_date_utc(*d)).collect();
    assert_eq!(
        picked_dates,
        vec![
            "2026-12-29",
            "2026-12-30",
            "2027-01-01",
            "2027-01-02",
            "2027-01-03",
            "2027-01-05"
        ]
    );
    // After UTC midnight the previous day is still selected for lookback so
    // matches that finished late yesterday stay in the incoming list.
    let next_day = time::days_from_civil(2026, 12, 30) * 86_400;
    let next_day_picked: Vec<String> = espn::select_target_dates(&epl_dates, next_day, 7)
        .iter()
        .map(|d| time::format_date_utc(*d))
        .collect();
    assert_eq!(
        next_day_picked,
        vec![
            "2026-12-29",
            "2026-12-30",
            "2027-01-01",
            "2027-01-02",
            "2027-01-03",
            "2027-01-05",
            "2027-01-06"
        ]
    );
    // UCL has no match in the 7-day window: its next matchday (Jan 20) is still included.
    let ucl_dates = espn::extract_ondays_dates(ESPN_ONDAYS_UCL.as_bytes());
    let ucl_picked: Vec<String> = espn::select_target_dates(&ucl_dates, today, 7)
        .iter()
        .map(|d| time::format_date_utc(*d))
        .collect();
    assert_eq!(ucl_picked, vec!["2027-01-19", "2027-01-20"]);
    // DFB-Pokal next matchday block is 2027-02-02 + 2027-02-03.
    let dfb_dates = espn::extract_ondays_dates(ESPN_ONDAYS_DFB.as_bytes());
    let dfb_picked: Vec<String> = espn::select_target_dates(&dfb_dates, today, 7)
        .iter()
        .map(|d| time::format_date_utc(*d))
        .collect();
    assert_eq!(dfb_picked, vec!["2027-02-02", "2027-02-03"]);
    assert!(espn::select_target_dates(&[], today, 7).is_empty());
    assert!(espn::extract_ondays_dates(b"{}").is_empty());
}

// ---------------------------------------------------------------------------
// footybite parsing
// ---------------------------------------------------------------------------

#[test]
fn footybite_parse_home_maps_leagues_and_builds_urls() {
    let now = ts("2026-12-29T16:00:00Z");
    let matches = footybite::parse_page(FB_HOME, now);
    assert_eq!(matches.len(), 3);
    let spurs = matches
        .iter()
        .find(|m| m.home == "Tottenham Hotspur")
        .expect("spurs");
    assert_eq!(spurs.away, "Brighton & Hove Albion");
    assert_eq!(spurs.kickoff_epoch, TOTTENHAM_KICKOFF);
    assert_eq!(
        spurs.footybite_url.as_deref(),
        Some("https://footybite.gd/Tottenham-Hotspur-vs-Brighton-&-Hove-Albion/81455")
    );
    assert_eq!(spurs.status, "upcoming");
    assert_eq!(spurs.league_key, "epl");
    assert_eq!(spurs.clock, None);
    assert!(matches.iter().all(|m| m.source == SOURCE_FOOTYBITE));
    assert!(matches.iter().all(|m| m.league_key == "epl"));
}

#[test]
fn footybite_parse_tomorrow_and_fa_cup_and_ligue1() {
    let now = ts("2026-12-29T16:00:00Z");
    let tomorrow = footybite::parse_page(FB_TOMORROW, now);
    assert_eq!(tomorrow.len(), 7);
    assert!(tomorrow.iter().all(|m| m.league_key == "epl"));
    assert!(tomorrow
        .iter()
        .all(|m| time::format_date_utc(m.kickoff_epoch) == "2026-12-30"));
    let coventry = tomorrow
        .iter()
        .find(|m| m.home == "Coventry City")
        .expect("coventry");
    assert_eq!(coventry.kickoff_epoch, ts("2026-12-30T19:30:00Z"));
    let villa = tomorrow
        .iter()
        .find(|m| m.home == "Aston Villa")
        .expect("villa");
    assert_eq!(villa.kickoff_epoch, ts("2026-12-30T20:15:00Z"));
    let fa = footybite::parse_page(FB_FA_CUP, now);
    assert_eq!(fa.len(), 2);
    assert_eq!(fa[0].league_key, "fa_cup");
    assert_eq!(fa[0].kickoff_epoch, ts("2027-01-08T19:30:00Z"));
    let ligue1 = footybite::parse_page(FB_LIGUE1, now);
    assert_eq!(ligue1.len(), 2);
    assert_eq!(ligue1[0].league_key, "ligue1");
}

#[test]
fn footybite_status_is_time_based_not_data_live() {
    let now = ts("2026-12-29T16:00:00Z");
    let at = |offset: i64| footybite::parse_page(FB_HOME, TOTTENHAM_KICKOFF + offset);
    let find_spurs = |matches: Vec<ProviderMatch>| {
        matches
            .into_iter()
            .find(|m| m.home == "Tottenham Hotspur")
            .unwrap()
            .status
    };
    assert_eq!(find_spurs(at(-301)), "upcoming");
    assert_eq!(find_spurs(at(-299)), "live");
    assert_eq!(find_spurs(at(60)), "live");
    assert_eq!(find_spurs(at(150 * 60)), "live");
    assert_eq!(find_spurs(at(150 * 60 + 1)), "finished");
    assert_eq!(footybite::parse_page(FB_HOME, now).len(), 3);

    let stale = r#"<div class="league-header"><span>Premier League</span></div>
        <a href="/A-vs-B/1" class="modern-match-card fb-match-card" data-search="a vs b premier league"
           data-live="1" data-ended="0" data-uk-date="2026-12-29" data-uk-time="19:30">
          <span class="fb-team-text">Tottenham Hotspur</span>
          <span class="fb-team-text">Brighton &amp; Hove Albion</span>
        </a>"#;
    let parsed = footybite::parse_page(stale, ts("2026-12-29T16:00:00Z"));
    assert_eq!(parsed.len(), 1);
    assert_eq!(parsed[0].status, "upcoming");
}

// ---------------------------------------------------------------------------
// Livescore parsing
// ---------------------------------------------------------------------------

#[test]
fn livescore_parse_today_maps_epl_and_drops_other_leagues() {
    let matches = livescore::parse_day(LS_TODAY.as_bytes());
    assert_eq!(matches.len(), 3);
    assert!(matches.iter().all(|m| m.league_key == "epl"));
    let spurs = matches
        .iter()
        .find(|m| m.home == "Tottenham Hotspur")
        .expect("spurs");
    assert_eq!(spurs.away, "Brighton");
    assert_eq!(spurs.kickoff_epoch, TOTTENHAM_KICKOFF);
    assert_eq!(spurs.status, "upcoming");
    assert_eq!(spurs.score_home, None);
    let hull = matches
        .iter()
        .find(|m| m.home == "Hull City")
        .expect("hull");
    assert_eq!(hull.away, "Leeds United");
    assert_eq!(hull.kickoff_epoch, ts("2026-12-29T19:30:00Z"));
}

#[test]
fn livescore_parse_cup_round_names_and_seriea() {
    let matches = livescore::parse_day(LS_JAN5.as_bytes());
    assert_eq!(matches.len(), 4);
    let copa: Vec<_> = matches
        .iter()
        .filter(|m| m.league_key == "copa_del_rey")
        .collect();
    assert_eq!(copa.len(), 1);
    assert_eq!(copa[0].kickoff_epoch, ts("2027-01-05T20:00:00Z"));
    let trophy: Vec<_> = matches
        .iter()
        .filter(|m| m.league_key == "efl_trophy")
        .collect();
    assert_eq!(trophy.len(), 1);
    assert_eq!(trophy[0].kickoff_epoch, ts("2027-01-05T19:45:00Z"));
    let seriea: Vec<_> = matches
        .iter()
        .filter(|m| m.league_key == "seriea")
        .collect();
    assert_eq!(seriea.len(), 2);
    assert!(matches.iter().all(|m| m.status == "upcoming"));
}

#[test]
fn livescore_halftime_and_live_and_finished_statuses_parse() {
    let raw = r#"{
      "Stages": [{
        "Snm": "Premier League", "Cnm": "England", "CompN": "Premier League",
        "Events": [
          {"Eps":"HT","Esd":"20261229150000","Tr1":"1","Tr2":"0",
           "T1":[{"Nm":"Arsenal"}],"T2":[{"Nm":"Chelsea"}]},
          {"Eps":"2H","Esd":"20261229150000","Tr1":"2","Tr2":"1",
           "T1":[{"Nm":"Liverpool"}],"T2":[{"Nm":"Everton"}]},
          {"Eps":"FT","Esd":"20261229150000","Tr1":"0","Tr2":"0",
           "T1":[{"Nm":"Fulham"}],"T2":[{"Nm":"Brentford"}]}
        ]
      }]
    }"#;
    let matches = livescore::parse_day(raw.as_bytes());
    assert_eq!(matches.len(), 3);
    let ht = &matches[0];
    assert_eq!(ht.status, "halftime");
    assert_eq!(ht.clock.as_deref(), Some("45'"));
    assert_eq!(ht.period, Some(1));
    assert_eq!(ht.score_home, Some(1));
    assert_eq!(ht.score_away, Some(0));
    let live = &matches[1];
    assert_eq!(live.status, "live");
    assert_eq!(live.period, Some(2));
    assert_eq!(live.score_home, Some(2));
    assert_eq!(live.score_away, Some(1));
    let ft = &matches[2];
    assert_eq!(ft.status, "finished");
    assert_eq!(ft.score_home, Some(0));
    assert_eq!(ft.score_away, Some(0));
}

// ---------------------------------------------------------------------------
// Merge / dedupe / stable id
// ---------------------------------------------------------------------------

fn espn_spurs() -> ProviderMatch {
    espn::parse_scoreboard(ESPN_EPL.as_bytes(), league::find_by_key("epl").unwrap())
        .into_iter()
        .find(|m| m.home == "Tottenham Hotspur")
        .unwrap()
}

fn footybite_spurs() -> ProviderMatch {
    footybite::parse_page(FB_HOME, ts("2026-12-29T16:00:00Z"))
        .into_iter()
        .find(|m| m.home == "Tottenham Hotspur")
        .unwrap()
}

#[test]
fn merge_espn_and_footybite_same_match_into_one_stable_id() {
    let now = ts("2026-12-29T16:00:00Z");
    let espn_m = espn_spurs();
    let fb_m = footybite_spurs();
    let a = merge::merge_matches(vec![fb_m.clone(), espn_m.clone()], now);
    let b = merge::merge_matches(vec![espn_m, fb_m], now);
    assert_eq!(a.len(), 1);
    assert_eq!(a, b);
    let m = &a[0];
    assert_eq!(m.id.len(), 16);
    assert!(m.id.chars().all(|c| c.is_ascii_hexdigit()));
    assert_eq!(m.sources, vec!["espn".to_string(), "footybite".to_string()]);
    assert_eq!(m.status, "upcoming");
    assert_eq!(m.home_team, "Tottenham Hotspur");
    assert_eq!(m.away_team, "Brighton & Hove Albion");
    assert_eq!(m.title, "Tottenham Hotspur vs Brighton & Hove Albion");
    assert_eq!(m.kickoff_utc, TOTTENHAM_KICKOFF_ISO);
    assert_eq!(
        m.footybite_url.as_deref(),
        Some("https://footybite.gd/Tottenham-Hotspur-vs-Brighton-&-Hove-Albion/81455")
    );
    assert_eq!(m.league_key, "epl");
    assert_eq!(m.league_name, "Premier League");
    assert_eq!(m.country_code.as_deref(), Some("gb-eng"));
    assert_eq!(m.competition_key, None);
    assert_eq!(m.competition_type.as_deref(), Some("league"));
    assert_eq!(m.ended_at_utc, None);
    assert_eq!(m.estimated_ended_at_utc, None);
    assert_eq!(m.headline, None);
}

#[test]
fn merge_kickoff_tolerance_and_team_aliases() {
    let base = TOTTENHAM_KICKOFF;
    let now = base - 3600;
    let espn_m = pm(
        SOURCE_ESPN,
        "epl",
        "Manchester City",
        "Everton",
        base,
        "upcoming",
    );
    let fb_close = pm(
        SOURCE_FOOTYBITE,
        "epl",
        "Man City",
        "Everton",
        base + 300,
        "upcoming",
    );
    let merged = merge::merge_matches(vec![espn_m.clone(), fb_close], now);
    assert_eq!(merged.len(), 1);
    assert_eq!(merged[0].kickoff_utc, time::format_iso_utc(base));
    assert_eq!(merged[0].home_team, "Manchester City");

    let fb_far = pm(
        SOURCE_FOOTYBITE,
        "epl",
        "Man City",
        "Everton",
        base + 660,
        "upcoming",
    );
    let separate = merge::merge_matches(vec![espn_m, fb_far], now);
    assert_eq!(separate.len(), 2);

    let utd_espn = pm(
        SOURCE_ESPN,
        "epl",
        "Manchester United",
        "Sunderland",
        base,
        "upcoming",
    );
    let utd_fb = pm(
        SOURCE_FOOTYBITE,
        "epl",
        "Man Utd",
        "Sunderland",
        base,
        "upcoming",
    );
    assert_eq!(merge::merge_matches(vec![utd_espn, utd_fb], now).len(), 1);

    let city = pm(
        SOURCE_ESPN,
        "epl",
        "Manchester City",
        "Arsenal",
        base,
        "upcoming",
    );
    let utd = pm(
        SOURCE_FOOTYBITE,
        "epl",
        "Manchester United",
        "Arsenal",
        base,
        "upcoming",
    );
    assert_eq!(merge::merge_matches(vec![city, utd], now).len(), 2);

    assert!(merge::teams_similar(
        &merge::normalize_team_name("Tottenham"),
        &merge::normalize_team_name("Tottenham Hotspur")
    ));
    assert!(merge::teams_similar(
        &merge::normalize_team_name("Brighton"),
        &merge::normalize_team_name("Brighton & Hove Albion")
    ));
    assert!(!merge::teams_similar(
        &merge::normalize_team_name("Manchester City"),
        &merge::normalize_team_name("Manchester United")
    ));
    assert!(merge::normalize_team_name("Atlético Madrid") == "atletico madrid");
}

#[test]
fn merge_brighton_truncated_manchester_un_keeps_espn_canonical_name_and_logo() {
    let kickoff = TOTTENHAM_KICKOFF;
    let now = kickoff - 3600;
    let footybite_m = pm(
        SOURCE_FOOTYBITE,
        "epl",
        "Brighton & Hove Albion",
        "Manchester Un",
        kickoff,
        "upcoming",
    );
    let mut espn_m = pm(
        SOURCE_ESPN,
        "epl",
        "Brighton & Hove Albion",
        "Manchester United",
        kickoff,
        "upcoming",
    );
    espn_m.away_team_logo = Some("https://a.espncdn.com/i/teamlogos/soccer/500/360.png".into());
    espn_m.home_team_logo = Some("https://a.espncdn.com/i/teamlogos/soccer/500/331.png".into());

    let merged = merge::merge_matches(vec![footybite_m, espn_m], now);
    assert_eq!(merged.len(), 1);
    let m = &merged[0];
    assert_eq!(m.home_team, "Brighton & Hove Albion");
    assert_eq!(m.away_team, "Manchester United");
    assert_eq!(m.title, "Brighton & Hove Albion vs Manchester United");
    assert_eq!(
        m.away_team_logo.as_deref(),
        Some("https://a.espncdn.com/i/teamlogos/soccer/500/360.png")
    );
    assert_eq!(
        m.home_team_logo.as_deref(),
        Some("https://a.espncdn.com/i/teamlogos/soccer/500/331.png")
    );
    assert_eq!(m.sources, vec!["espn".to_string(), "footybite".to_string()]);
}

#[test]
fn teams_similar_prefix_match_requires_equal_token_count_and_long_exact_anchor() {
    let sim = |a: &str, b: &str| {
        merge::teams_similar(
            &merge::normalize_team_name(a),
            &merge::normalize_team_name(b),
        )
    };
    // Truncated last token + exact long anchor in the same position.
    assert!(sim("Manchester Un", "Manchester United"));
    assert!(sim("Manchester United", "Manchester Un"));
    assert!(sim("Wolverhampton Wander", "Wolverhampton Wanderers"));
    // Same token count, but position 2 differs -> no match.
    assert!(!sim("Manchester City", "Manchester United"));
    // Equal token count, positional prefixes, but no exact token >= 4 chars.
    assert!(!sim("Abc Def", "Abcd Defg"));
    // No anchor on short truncated tokens only.
    assert!(!sim("Ab Cd", "Abc Cde"));
}

#[test]
fn teams_similar_rejects_reserve_and_youth_team_suffix_mismatch() {
    let sim = |a: &str, b: &str| {
        merge::teams_similar(
            &merge::normalize_team_name(a),
            &merge::normalize_team_name(b),
        )
    };
    assert!(!sim("Real Sociedad II", "Real Sociedad"));
    assert!(!sim("Real Sociedad", "Real Sociedad II"));
    assert!(!sim("Real Sociedad B", "Real Sociedad"));
    assert!(!sim("Manchester United U21", "Manchester United"));
    assert!(!sim("Manchester United U23", "Manchester United"));
    assert!(!sim("Real Madrid Reserves", "Real Madrid"));
    // Valid subset matches must still hold.
    assert!(sim("Brighton", "Brighton & Hove Albion"));
    assert!(sim("Tottenham", "Tottenham Hotspur"));
    assert!(sim("Man Utd", "Manchester United"));

    let kickoff = TOTTENHAM_KICKOFF;
    let now = kickoff - 3600;
    let first = pm(
        SOURCE_ESPN,
        "epl",
        "Real Sociedad II",
        "Sevilla",
        kickoff,
        "upcoming",
    );
    let second = pm(
        SOURCE_FOOTYBITE,
        "epl",
        "Real Sociedad",
        "Sevilla",
        kickoff,
        "upcoming",
    );
    assert_eq!(merge::merge_matches(vec![first, second], now).len(), 2);
}

#[test]
fn merge_prefers_espn_status_and_fills_footybite_url() {
    let kickoff = TOTTENHAM_KICKOFF;
    let now = kickoff + 3 * 3600;
    let mut espn_m = pm(
        SOURCE_ESPN,
        "epl",
        "Tottenham Hotspur",
        "Brighton & Hove Albion",
        kickoff,
        "finished",
    );
    espn_m.score_home = Some(2);
    espn_m.score_away = Some(1);
    let mut ls = pm(
        SOURCE_LIVESCORE,
        "epl",
        "Tottenham Hotspur",
        "Brighton",
        kickoff + 60,
        "halftime",
    );
    ls.clock = Some("45'".to_string());
    ls.period = Some(1);
    ls.score_home = Some(1);
    ls.score_away = Some(1);
    let mut fb = pm(
        SOURCE_FOOTYBITE,
        "epl",
        "Tottenham Hotspur",
        "Brighton & Hove Albion",
        kickoff,
        "live",
    );
    fb.footybite_url = Some("https://footybite.gd/x/81455".to_string());
    let merged = merge::merge_matches(vec![fb, ls, espn_m], now);
    assert_eq!(merged.len(), 1);
    let m = &merged[0];
    assert_eq!(m.status, "finished");
    assert_eq!(m.score_home, Some(2));
    assert_eq!(m.score_away, Some(1));
    assert_eq!(m.clock, None);
    assert_eq!(m.period, None);
    assert_eq!(m.sources, vec!["espn", "livescore", "footybite"]);
    assert_eq!(
        m.footybite_url.as_deref(),
        Some("https://footybite.gd/x/81455")
    );
    assert_eq!(m.ended_at_utc, None);
    assert_eq!(
        m.estimated_ended_at_utc.as_deref(),
        Some("2026-12-29T21:35:00Z") // kickoff + 125 minutes
    );
}

#[test]
fn merge_uses_secondary_fields_and_estimates_end_only_when_finished() {
    let kickoff = TOTTENHAM_KICKOFF;
    let now = kickoff + 3 * 3600;
    let mut ls_finished = pm(
        SOURCE_LIVESCORE,
        "epl",
        "Everton",
        "Manchester City",
        kickoff,
        "finished",
    );
    ls_finished.score_home = Some(0);
    ls_finished.score_away = Some(3);
    let merged = merge::merge_matches(vec![ls_finished], now);
    assert_eq!(merged.len(), 1);
    assert_eq!(merged[0].sources, vec!["livescore".to_string()]);
    assert_eq!(merged[0].score_away, Some(3));
    assert_eq!(
        merged[0].estimated_ended_at_utc.as_deref(),
        Some("2026-12-29T21:35:00Z")
    );

    let mut live = pm(
        SOURCE_LIVESCORE,
        "epl",
        "Hull City",
        "Leeds United",
        kickoff,
        "halftime",
    );
    live.clock = Some("45'".to_string());
    live.period = Some(1);
    live.score_home = Some(0);
    live.score_away = Some(1);
    live.headline = Some("source headline".to_string());
    let merged_live = merge::merge_matches(vec![live], now);
    assert_eq!(merged_live[0].status, "halftime");
    assert_eq!(merged_live[0].estimated_ended_at_utc, None);
    assert_eq!(merged_live[0].headline.as_deref(), Some("source headline"));

    let fb_upcoming = pm(
        SOURCE_FOOTYBITE,
        "fa_cup",
        "Leicester City",
        "Wigan Athletic",
        ts("2027-01-08T19:30:00Z"),
        "upcoming",
    );
    let merged_up = merge::merge_matches(vec![fb_upcoming], ts("2026-12-29T16:00:00Z"));
    assert_eq!(merged_up.len(), 1);
    assert_eq!(merged_up[0].estimated_ended_at_utc, None);
    assert_eq!(merged_up[0].ended_at_utc, None);
}

#[test]
fn merge_filters_matches_older_than_past_window() {
    let now = TOTTENHAM_KICKOFF;
    let stale = pm(
        SOURCE_ESPN,
        "epl",
        "A",
        "B",
        now - merge::PAST_WINDOW_SECS - 1,
        "finished",
    );
    let kept = pm(
        SOURCE_ESPN,
        "epl",
        "C",
        "D",
        now - merge::PAST_WINDOW_SECS + 60,
        "finished",
    );
    let future = pm(SOURCE_ESPN, "epl", "E", "F", now + 86400 * 30, "upcoming");
    let merged = merge::merge_matches(vec![stale, kept, future], now);
    assert_eq!(merged.len(), 2);
    assert_eq!(merged[0].home_team, "C");
    assert_eq!(merged[1].home_team, "E");
}

#[test]
fn merge_past_window_covers_full_utc_lookback_day() {
    // 30h window: a 20:15 UTC kickoff from yesterday is retained at 03:51 UTC.
    let now = ts("2026-12-30T03:51:00Z");
    let yesterday_early = pm(
        SOURCE_ESPN,
        "epl",
        "Hull City",
        "Leeds United",
        ts("2026-12-29T19:30:00Z"),
        "finished",
    );
    let yesterday_late = pm(
        SOURCE_ESPN,
        "epl",
        "Everton",
        "Manchester City",
        ts("2026-12-29T20:15:00Z"),
        "finished",
    );
    let too_old = pm(
        SOURCE_ESPN,
        "epl",
        "Old Home",
        "Old Away",
        ts("2026-12-28T20:00:00Z"),
        "finished",
    );
    let merged = merge::merge_matches(vec![yesterday_early, yesterday_late, too_old], now);
    assert_eq!(merged.len(), 2);
    assert!(merged.iter().all(|m| m.status == "finished"));
    assert!(merge::PAST_WINDOW_SECS >= 30 * 3600 - 60);
}

#[test]
fn merge_is_order_independent_and_sorts_by_kickoff() {
    let now = ts("2026-12-29T16:00:00Z");
    let a = pm(
        SOURCE_ESPN,
        "epl",
        "Hull City",
        "Leeds United",
        TOTTENHAM_KICKOFF,
        "upcoming",
    );
    let b = pm(
        SOURCE_ESPN,
        "epl",
        "Everton",
        "Manchester City",
        ts("2026-12-29T20:15:00Z"),
        "upcoming",
    );
    let c = pm(
        SOURCE_ESPN,
        "ucl",
        "Fenerbahce",
        "Villarreal",
        ts("2027-01-20T17:45:00Z"),
        "upcoming",
    );
    let forward = merge::merge_matches(vec![c.clone(), a.clone(), b.clone()], now);
    let backward = merge::merge_matches(vec![b, a, c], now);
    assert_eq!(forward, backward);
    assert_eq!(forward.len(), 3);
    assert_eq!(forward[0].home_team, "Hull City");
    assert_eq!(forward[1].home_team, "Everton");
    assert_eq!(forward[2].home_team, "Fenerbahce");
}

// ---------------------------------------------------------------------------
// Orchestration / fallback / cache
// ---------------------------------------------------------------------------

#[test]
fn list_result_partial_provider_failure_returns_other_sources() {
    let now = ts("2026-12-29T16:00:00Z");
    let kickoff = TOTTENHAM_KICKOFF;
    let fb = footybite_spurs();
    let mut ls = pm(
        SOURCE_LIVESCORE,
        "epl",
        "Tottenham Hotspur",
        "Brighton & Hove Albion",
        kickoff,
        "upcoming",
    );
    ls.clock = None;
    let espn_err = SportsError::new(ErrorCode::ProviderFailed, "espn", "upstream 503");
    let result = build_list_result(
        vec![
            ("espn", Err(espn_err)),
            ("footybite", Ok(vec![fb])),
            ("livescore", Ok(vec![ls])),
        ],
        now,
    )
    .expect("partial success");
    assert_eq!(result.matches.len(), 1);
    assert_eq!(result.matches[0].sources, vec!["livescore", "footybite"]);
    assert_eq!(
        result.sources_ok,
        vec!["footybite".to_string(), "livescore".to_string()]
    );
    assert_eq!(result.sources_failed.len(), 1);
    assert_eq!(result.sources_failed[0].source, "espn");
    assert_eq!(
        result.sources_failed[0].code.as_deref(),
        Some("provider_failed")
    );
    assert!(result.sources_failed[0].message.contains("503"));
}

#[test]
fn list_result_all_providers_fail_is_error_with_context() {
    let now = ts("2026-12-29T16:00:00Z");
    let err = |source| SportsError::new(ErrorCode::ProviderFailed, source, "boom");
    let result = build_list_result(
        vec![
            ("espn", Err(err("espn"))),
            ("footybite", Err(err("footybite"))),
            ("livescore", Err(err("livescore"))),
        ],
        now,
    );
    let error = result.expect_err("all providers must fail");
    assert_eq!(error.code, ErrorCode::AllProvidersFailed);
    for (source, alias) in [
        ("espn", "sports-source-1"),
        ("footybite", "sports-source-2"),
        ("livescore", "sports-source-3"),
    ] {
        assert!(
            error.detail.contains(alias),
            "missing {alias} in {}",
            error.detail
        );
        assert!(
            !error.detail.contains(source),
            "real source name {source} leaked in {}",
            error.detail
        );
    }
    assert!(build_list_result(vec![], now).is_err());
}

#[test]
fn list_result_provider_with_zero_matches_counts_as_ok() {
    let now = ts("2026-12-29T16:00:00Z");
    let a = pm(
        SOURCE_ESPN,
        "epl",
        "Hull City",
        "Leeds United",
        TOTTENHAM_KICKOFF,
        "upcoming",
    );
    let result = build_list_result(
        vec![
            ("espn", Ok(vec![a])),
            ("footybite", Ok(vec![])),
            (
                "livescore",
                Err(SportsError::new(ErrorCode::Network, "livescore", "timeout")),
            ),
        ],
        now,
    )
    .expect("espn success");
    assert_eq!(
        result.sources_ok,
        vec!["espn".to_string(), "footybite".to_string()]
    );
    assert_eq!(result.sources_failed.len(), 1);
    assert_eq!(result.sources_failed[0].source, "livescore");
    assert_eq!(
        result.sources_failed[0].code.as_deref(),
        Some("network_error")
    );
}

#[test]
fn list_cache_returns_cached_within_ttl_and_expires() {
    let t0 = Instant::now();
    let cache = ListCache::new();
    assert!(cache.get(t0).is_none());
    let result = SportsListResult {
        matches: vec![],
        sources_ok: vec!["espn".to_string()],
        sources_failed: vec![],
    };
    cache.store_at(result.clone(), t0);
    assert_eq!(cache.get(t0), Some(result.clone()));
    assert_eq!(
        cache.get(t0 + LIST_CACHE_TTL - Duration::from_secs(1)),
        Some(result)
    );
    assert!(cache.get(t0 + LIST_CACHE_TTL).is_none());
    assert!(cache
        .get(t0 + LIST_CACHE_TTL + Duration::from_secs(5))
        .is_none());
}

#[tokio::test]
async fn list_matches_with_serves_cache_and_falls_back_when_others_fail() {
    let now = ts("2026-12-29T16:00:00Z");
    let espn_epl_url = "https://site.api.espn.com/apis/site/v2/sports/soccer/eng.1/scoreboard";
    let transport = ScriptedTransport::new(&[(espn_epl_url, Reply::Ok(200, ESPN_EPL.to_string()))]);
    let cache = ListCache::new();
    let t0 = Instant::now();
    let first = list_matches_with(&transport, &cache, now, t0)
        .await
        .expect("espn fallback works");
    assert_eq!(first.matches.len(), 3);
    assert_eq!(first.sources_ok, vec!["espn".to_string()]);
    assert_eq!(
        first
            .sources_failed
            .iter()
            .map(|f| f.source.as_str())
            .collect::<Vec<_>>(),
        vec!["footybite", "livescore"]
    );
    let after_first = transport.call_count();
    assert!(after_first > 0);

    let second = list_matches_with(&transport, &cache, now + 1, t0 + Duration::from_secs(5))
        .await
        .expect("cached result");
    assert_eq!(second, first);
    assert_eq!(
        transport.call_count(),
        after_first,
        "cache hit must not refetch"
    );

    let _third = list_matches_with(
        &transport,
        &cache,
        now + 2,
        t0 + LIST_CACHE_TTL + Duration::from_secs(1),
    )
    .await
    .expect("refetch after ttl");
    assert!(
        transport.call_count() > after_first,
        "expired cache must refetch"
    );
}

#[tokio::test]
async fn espn_fetch_requests_yesterday_scoreboard_after_utc_midnight() {
    let now = ts("2026-12-30T03:00:00Z");
    let ondays_url = "https://sports.core.api.espn.com/v2/sports/soccer/leagues/eng.1/seasons/2026/types/1/calendar/ondays?lang=en&region=us";
    let yesterday_url =
        "https://site.api.espn.com/apis/site/v2/sports/soccer/eng.1/scoreboard?dates=20261229";
    let transport = ScriptedTransport::new(&[
        (ondays_url, Reply::Ok(200, ESPN_ONDAYS_EPL.to_string())),
        (yesterday_url, Reply::Ok(200, ESPN_EPL_FINISHED.to_string())),
    ]);
    let matches = espn::fetch(&transport, now)
        .await
        .expect("espn lookback scoreboard ok");
    let calls = transport.called_urls();
    assert!(
        calls.iter().any(|url| url == yesterday_url),
        "ESPN fetch must request yesterday's scoreboard: {calls:?}"
    );
    assert_eq!(matches.len(), 3);
    assert!(matches
        .iter()
        .all(|m| m.source == SOURCE_ESPN && m.status == "finished"));
}

#[tokio::test]
async fn livescore_fetch_includes_yesterday_lookback_day() {
    let now = ts("2026-12-30T03:00:00Z");
    let yesterday_url =
        "https://prod-public-api.livescore.com/v1/api/app/date/soccer/20261229/0?MD=1";
    let transport =
        ScriptedTransport::new(&[(yesterday_url, Reply::Ok(200, LS_TODAY.to_string()))]);
    let matches = livescore::fetch(&transport, now)
        .await
        .expect("livescore yesterday ok");
    let calls = transport.called_urls();
    assert!(
        calls.iter().any(|url| url == yesterday_url),
        "livescore fetch must request yesterday: {calls:?}"
    );
    assert_eq!(matches.len(), 3);
}

#[tokio::test]
async fn footybite_fetch_requests_yesterday_page() {
    let now = ts("2026-12-30T03:00:00Z");
    let yesterday_url = "https://footybite.gd/date/yesterday";
    let transport = ScriptedTransport::new(&[(yesterday_url, Reply::Ok(200, FB_HOME.to_string()))]);
    let _matches = footybite::fetch(&transport, now)
        .await
        .expect("footybite yesterday ok");
    let calls = transport.called_urls();
    assert!(
        calls.iter().any(|url| url == yesterday_url),
        "footybite fetch must request /date/yesterday: {calls:?}"
    );
}

#[tokio::test]
async fn providers_fetch_parse_real_fixtures_from_scripted_transport() {
    let rules = [
        ("https://footybite.gd/", Reply::Ok(200, FB_HOME.to_string())),
        (
            "https://prod-public-api.livescore.com/v1/api/app/date/soccer/20261229/0?MD=1",
            Reply::Ok(200, LS_TODAY.to_string()),
        ),
    ];
    let transport = ScriptedTransport::new(&rules);
    let now = ts("2026-12-29T16:00:00Z");
    let fb = footybite::fetch(&transport, now)
        .await
        .expect("footybite page ok");
    assert_eq!(fb.len(), 3);
    let ls = livescore::fetch(&transport, now)
        .await
        .expect("livescore today ok");
    assert_eq!(ls.len(), 3);
}

// ---------------------------------------------------------------------------
// Health probe
// ---------------------------------------------------------------------------

fn probe_green() -> HlsProbe {
    HlsProbe {
        playlist_ok: true,
        status: Some(200),
        transport_failed: false,
        invalid_playlist: false,
        latency_ms: 400,
        height: Some(1080),
        bandwidth_bps: Some(8_000_000),
        frame_rate: Some(60.0),
        audio_ok: true,
        segment_ok: true,
        segment_bytes: 5_000_000,
        segment_ms: 2_000,
    }
}

#[test]
fn health_classify_green_orange_red_thresholds() {
    let h = classify_probe(&probe_green());
    assert_eq!(
        (h.state.as_str(), h.reason.as_str()),
        ("green", "stable_hd")
    );

    let mut p = probe_green();
    p.height = Some(720);
    let h = classify_probe(&p);
    assert_eq!(
        (h.state.as_str(), h.reason.as_str()),
        ("orange", "low_resolution")
    );

    let mut p = probe_green();
    p.bandwidth_bps = Some(3_000_000);
    assert_eq!(classify_probe(&p).reason, "low_bitrate");

    let mut p = probe_green();
    p.bandwidth_bps = None;
    assert_eq!(classify_probe(&p).reason, "unknown_bandwidth");

    let mut p = probe_green();
    p.latency_ms = 3_000;
    assert_eq!(classify_probe(&p).reason, "slow_start");

    let mut p = probe_green();
    p.segment_bytes = 2_000_000; // 8 Mbps < 2x 8 Mbps
    p.segment_ms = 2_000;
    let h = classify_probe(&p);
    assert_eq!(
        (h.state.as_str(), h.reason.as_str()),
        ("orange", "low_throughput")
    );

    let mut p = probe_green();
    p.status = Some(403);
    p.playlist_ok = false;
    assert_eq!(
        (
            classify_probe(&p).state.as_str(),
            classify_probe(&p).reason.as_str()
        ),
        ("red", "forbidden")
    );
    p.status = Some(404);
    assert_eq!(classify_probe(&p).reason, "not_found");
    p.status = Some(502);
    assert_eq!(classify_probe(&p).reason, "upstream_error");

    let mut p = probe_green();
    p.status = None;
    p.playlist_ok = false;
    p.transport_failed = true;
    assert_eq!(classify_probe(&p).reason, "timeout_or_network");

    let mut p = probe_green();
    p.playlist_ok = false;
    p.invalid_playlist = true;
    assert_eq!(classify_probe(&p).reason, "invalid_playlist");

    let mut p = probe_green();
    p.segment_ok = false;
    assert_eq!(classify_probe(&p).reason, "segment_failed");
    assert!(h.checked_at.ends_with('Z'));
}

#[test]
fn parse_playlist_picks_highest_bandwidth_variant_and_resolves_uri() {
    let master = "#EXTM3U\n\
#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720,CODECS=\"avc1.4d401f\"\n\
low/index.m3u8\n\
#EXT-X-STREAM-INF:BANDWIDTH=9000000,AVERAGE-BANDWIDTH=8000000,RESOLUTION=1920x1080,CODECS=\"avc1.64002a\"\n\
high/index.m3u8\n";
    let info = parse_playlist(master, "https://cdn.example/live/master.m3u8").expect("master");
    assert!(info.is_master);
    assert_eq!(info.bandwidth_bps, Some(9_000_000));
    assert_eq!(info.height, Some(1080));
    assert_eq!(
        info.variant_url.as_deref(),
        Some("https://cdn.example/live/high/index.m3u8")
    );

    let media =
        "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\nseg-1.ts\n#EXTINF:4.0,\nseg-2.ts\n";
    let info = parse_playlist(media, "https://cdn.example/live/high/index.m3u8").expect("media");
    assert!(!info.is_master);
    assert_eq!(info.variant_url, None);
    assert_eq!(
        info.first_segment_url.as_deref(),
        Some("https://cdn.example/live/high/seg-1.ts")
    );
    assert!(parse_playlist("<html>no</html>", "https://cdn.example/x").is_none());
}

#[tokio::test]
async fn probe_matches_prelive_and_errors() {
    let now = ts("2026-12-29T16:00:00Z");
    let match_url = "https://footybite.gd/Tottenham-Hotspur-vs-Brighton-&-Hove-Albion/81455";
    let transport = ScriptedTransport::new(&[
        (match_url, Reply::Ok(200, FB_PRELIVE.to_string())),
        (
            "https://footybite.gd/Forbidden/1",
            Reply::Ok(403, "forbidden".to_string()),
        ),
        (
            "https://footybite.gd/Upstream/1",
            Reply::Ok(502, "bad gateway".to_string()),
        ),
        (
            "https://footybite.gd/Timeout/1",
            Reply::Err(TransportErrorKind::Timeout),
        ),
    ]);
    let h = health::probe_matches_with(&transport, now, "match-1", Some(match_url)).await;
    assert_eq!((h.state.as_str(), h.reason.as_str()), ("red", "pre_live"));
    assert_eq!(h.checked_at, "2026-12-29T16:00:00Z");

    let h = health::probe_matches_with(&transport, now, "match-1", None).await;
    assert_eq!(
        (h.state.as_str(), h.reason.as_str()),
        ("red", "no_stream_page")
    );

    let h = health::probe_matches_with(
        &transport,
        now,
        "match-1",
        Some("https://evil.example/match/1"),
    )
    .await;
    assert_eq!(h.reason, "invalid_url");

    let h = health::probe_matches_with(
        &transport,
        now,
        "match-1",
        Some("https://footybite.gd/Forbidden/1"),
    )
    .await;
    assert_eq!((h.state.as_str(), h.reason.as_str()), ("red", "forbidden"));

    let h = health::probe_matches_with(
        &transport,
        now,
        "match-1",
        Some("https://footybite.gd/Missing/1"),
    )
    .await;
    assert_eq!((h.state.as_str(), h.reason.as_str()), ("red", "not_found"));

    let h = health::probe_matches_with(
        &transport,
        now,
        "match-1",
        Some("https://footybite.gd/Upstream/1"),
    )
    .await;
    assert_eq!(
        (h.state.as_str(), h.reason.as_str()),
        ("red", "upstream_error")
    );

    let h = health::probe_matches_with(
        &transport,
        now,
        "match-1",
        Some("https://footybite.gd/Timeout/1"),
    )
    .await;
    assert_eq!(
        (h.state.as_str(), h.reason.as_str()),
        ("red", "timeout_or_network")
    );
}

#[tokio::test]
async fn probe_matches_direct_m3u8_in_page_probes_hls_green() {
    let now = ts("2026-12-29T16:00:00Z");
    let match_url = "https://footybite.gd/Test-vs-Live/90001";
    let page = r#"<html><body><script id="player-options" type="application/json">
      {"source":"https://hls.example/live/espn-1/index.m3u8","title":"x"}
    </script></body></html>"#;
    let master =
        "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=8000000,RESOLUTION=1920x1080\nvariant.m3u8\n";
    let media = "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\nseg-1.ts\n";
    let transport = ScriptedTransport::new(&[
        (match_url, Reply::Ok(200, page.to_string())),
        (
            "https://hls.example/live/espn-1/index.m3u8",
            Reply::Ok(200, master.to_string()),
        ),
        (
            "https://hls.example/live/espn-1/variant.m3u8",
            Reply::Ok(200, media.to_string()),
        ),
        (
            "https://hls.example/live/espn-1/seg-1.ts",
            Reply::Ok(200, "0123456789abcdef".to_string()),
        ),
    ]);
    let h = health::probe_matches_with(&transport, now, "match-2", Some(match_url)).await;
    assert_eq!(
        (h.state.as_str(), h.reason.as_str()),
        ("green", "stable_hd")
    );
    let calls = transport.called_urls();
    assert!(calls.iter().any(|u| u.ends_with("index.m3u8")));
    assert!(calls.iter().any(|u| u.ends_with("variant.m3u8")));
    assert!(calls.iter().any(|u| u.ends_with("seg-1.ts")));
}

#[tokio::test]
async fn probe_matches_follows_stream_row_link_and_classifies_orange_or_unresolved() {
    let now = ts("2026-12-29T16:00:00Z");
    let match_url = "https://footybite.gd/Test-vs-Orange/90002";
    let page = r#"<html><body>
      <div class="fb-stream-row" onclick="view(123)">
        <input type="hidden" value="https://mirror.example/embed/abc" id="linkk123">
      </div></body></html>"#;
    let embed = r#"<html><script>var src='https://cdn.example/live/720.m3u8';</script></html>"#;
    let master = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720\nv.m3u8\n";
    let media = "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\ns.ts\n";
    let transport = ScriptedTransport::new(&[
        (match_url, Reply::Ok(200, page.to_string())),
        ("https://mirror.example/embed/abc", Reply::Ok(200, embed.to_string())),
        ("https://cdn.example/live/720.m3u8", Reply::Ok(200, master.to_string())),
        ("https://cdn.example/live/v.m3u8", Reply::Ok(200, media.to_string())),
        ("https://cdn.example/live/s.ts", Reply::Ok(200, "seg".to_string())),
        (
            "https://footybite.gd/Unresolved/90003",
            Reply::Ok(
                200,
                r#"<div class="fb-stream-row"><input type="hidden" value="https://mirror.example/page" id="linkk1"></div>"#.to_string(),
            ),
        ),
        (
            "https://mirror.example/page",
            Reply::Ok(200, "<html>no playlist here</html>".to_string()),
        ),
        (
            "https://footybite.gd/Empty/90004",
            Reply::Ok(200, "<html><body>nothing</body></html>".to_string()),
        ),
    ]);
    let h = health::probe_matches_with(&transport, now, "match-3", Some(match_url)).await;
    assert_eq!(
        (h.state.as_str(), h.reason.as_str()),
        ("orange", "low_resolution")
    );

    let h = health::probe_matches_with(
        &transport,
        now,
        "match-3",
        Some("https://footybite.gd/Unresolved/90003"),
    )
    .await;
    assert_eq!(
        (h.state.as_str(), h.reason.as_str()),
        ("red", "unresolved_provider")
    );

    let h = health::probe_matches_with(
        &transport,
        now,
        "match-3",
        Some("https://footybite.gd/Empty/90004"),
    )
    .await;
    assert_eq!(
        (h.state.as_str(), h.reason.as_str()),
        ("red", "unavailable")
    );
}

#[tokio::test]
async fn probe_hls_via_local_mock_server_http() {
    let server = std::sync::Arc::new(tiny_http::Server::http("127.0.0.1:0").expect("mock bind"));
    let port = server.server_addr().to_ip().expect("mock ip").port();
    let server_thread = std::sync::Arc::clone(&server);
    let handle = std::thread::spawn(move || {
        // One megabyte keeps the measured throughput realistic for a 5s/8 Mbps
        // segment even when the local mock takes a millisecond or two.
        let big_segment = "x".repeat(1_000_000);
        let bodies = [
            (
                "/master.m3u8",
                "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=8000000,RESOLUTION=1920x1080\nvariant.m3u8\n",
            ),
            (
                "/variant.m3u8",
                "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\nseg.ts\n",
            ),
            ("/seg.ts", big_segment.as_str()),
        ];
        for _ in 0..bodies.len() {
            let Ok(request) = server_thread.recv() else {
                break;
            };
            let path = request.url().to_string();
            let body = bodies
                .iter()
                .find(|(p, _)| *p == path)
                .map(|(_, b)| *b)
                .unwrap_or("");
            let status = if body.is_empty() { 404 } else { 200 };
            let response = tiny_http::Response::from_string(body).with_status_code(status);
            let _ = request.respond(response);
        }
    });
    let transport = client::ReqwestTransport::new().expect("reqwest client");
    let url = format!("http://127.0.0.1:{port}/master.m3u8");
    let probe = health::probe_hls_url(&transport, &url, &[]).await;
    assert!(probe.playlist_ok, "master playlist ok");
    assert!(probe.segment_ok, "segment ok");
    assert_eq!(probe.height, Some(1080));
    assert_eq!(probe.bandwidth_bps, Some(8_000_000));
    let h = classify_probe(&probe);
    assert_eq!(
        (h.state.as_str(), h.reason.as_str()),
        ("green", "stable_hd")
    );
    handle.join().expect("mock server thread");
}

// ---------------------------------------------------------------------------
// Serde contract
// ---------------------------------------------------------------------------

#[test]
fn sports_match_serializes_camel_case_with_null_country_and_competition() {
    let now = ts("2026-12-29T16:00:00Z");
    let ucl_items =
        espn::parse_scoreboard(ESPN_UCL.as_bytes(), league::find_by_key("ucl").unwrap());
    let merged = merge::merge_matches(ucl_items, now);
    let value = serde_json::to_value(&merged[0]).unwrap();
    assert_eq!(value["leagueKey"], "ucl");
    assert_eq!(value["leagueName"], "Champions League");
    assert!(value.get("countryCode").is_some_and(|v| v.is_null()));
    assert_eq!(value["competitionKey"], "ucl");
    assert_eq!(value["competitionType"], "ucl");
    assert_eq!(value["kickoffUtc"], "2027-01-20T17:45:00Z");
    assert_eq!(value["status"], "upcoming");
    assert!(value.get("endedAtUtc").is_none());
    assert!(value.get("estimatedEndedAtUtc").is_none());

    let finished = espn::parse_scoreboard(
        ESPN_FINISHED.as_bytes(),
        league::find_by_key("ucl").unwrap(),
    );
    let merged_finished = merge::merge_matches(finished, ts("2026-12-09T18:00:00Z"));
    let value = serde_json::to_value(&merged_finished[0]).unwrap();
    assert_eq!(value["status"], "finished");
    assert!(value.get("estimatedEndedAtUtc").is_some());
    assert!(value.get("endedAtUtc").is_none());

    let health = SportsHealth {
        state: "green".to_string(),
        reason: "stable_hd".to_string(),
        checked_at: "2026-12-29T16:00:00Z".to_string(),
    };
    let value = serde_json::to_value(&health).unwrap();
    assert_eq!(value["checkedAt"], "2026-12-29T16:00:00Z");

    let list = SportsListResult {
        matches: vec![merged[0].clone()],
        sources_ok: vec!["espn".to_string()],
        sources_failed: vec![],
    };
    let value = serde_json::to_value(&list).unwrap();
    assert!(value["sourcesOk"].is_array());
    assert!(value["sourcesFailed"].is_array());
}

// ---------------------------------------------------------------------------
// Score edge cases: penalties, extra time, two-leg aggregate
// ---------------------------------------------------------------------------

#[test]
fn espn_parse_penalty_final_exposes_shootout_scores_and_phase() {
    let def = league::find_by_key("coppa_italia").unwrap();
    let matches = espn::parse_scoreboard(ESPN_COPPA_PENALTY.as_bytes(), def);
    assert_eq!(matches.len(), 1);
    let m = &matches[0];
    assert_eq!(m.home, "Napoli");
    assert_eq!(m.away, "Fiorentina");
    assert_eq!(m.status, "finished");
    assert_eq!((m.score_home, m.score_away), (Some(1), Some(1)));
    assert_eq!((m.penalty_home, m.penalty_away), (Some(4), Some(5)));
    assert_eq!(m.phase.as_deref(), Some("penalties"));
    assert_eq!(m.clock, None);
    assert_eq!(m.period, None);
}

#[test]
fn espn_parse_live_penalties_extra_time_and_halftime_phase() {
    let def = league::find_by_key("epl").unwrap();
    let base: serde_json::Value = serde_json::from_str(ESPN_EPL).unwrap();

    let mut penalty = base.clone();
    {
        let comp = &mut penalty["events"][0]["competitions"][0];
        comp["status"]["type"]["name"] = serde_json::json!("STATUS_IN_PROGRESS");
        comp["status"]["type"]["state"] = serde_json::json!("in");
        comp["status"]["type"]["description"] = serde_json::json!("In Progress");
        comp["status"]["period"] = serde_json::json!(5);
        comp["status"]["displayClock"] = serde_json::json!("90'");
        comp["competitors"][0]["score"] = serde_json::json!("1");
        comp["competitors"][1]["score"] = serde_json::json!("1");
        comp["competitors"][0]["shootoutScore"] = serde_json::json!(3);
        comp["competitors"][1]["shootoutScore"] = serde_json::json!(2);
    }
    let parsed = espn::parse_scoreboard(&serde_json::to_vec(&penalty).unwrap(), def);
    assert_eq!(parsed[0].status, "live");
    assert_eq!(parsed[0].phase.as_deref(), Some("penalties"));
    assert_eq!(parsed[0].clock, None);
    assert_eq!(
        (parsed[0].score_home, parsed[0].score_away),
        (Some(1), Some(1))
    );
    assert_eq!(
        (parsed[0].penalty_home, parsed[0].penalty_away),
        (Some(3), Some(2))
    );

    let mut extra_time = base.clone();
    {
        let comp = &mut extra_time["events"][0]["competitions"][0];
        comp["status"]["type"]["name"] = serde_json::json!("STATUS_EXTRA_TIME");
        comp["status"]["type"]["state"] = serde_json::json!("in");
        comp["status"]["type"]["description"] = serde_json::json!("Extra Time");
        comp["status"]["period"] = serde_json::json!(3);
        comp["status"]["displayClock"] = serde_json::json!("98'");
        comp["competitors"][0]["score"] = serde_json::json!("1");
        comp["competitors"][1]["score"] = serde_json::json!("1");
    }
    let parsed = espn::parse_scoreboard(&serde_json::to_vec(&extra_time).unwrap(), def);
    assert_eq!(parsed[0].status, "live");
    assert_eq!(parsed[0].phase.as_deref(), Some("extra_time"));
    assert_eq!(parsed[0].clock.as_deref(), Some("98'"));
    assert_eq!(parsed[0].period, Some(3));

    // Halftime keeps status halftime + 45'+x' clock and reports phase halftime.
    let halftime = espn::parse_scoreboard(ESPN_HALFTIME.as_bytes(), def);
    assert_eq!(halftime[0].status, "halftime");
    assert_eq!(halftime[0].phase.as_deref(), Some("halftime"));
    assert_eq!(halftime[0].clock.as_deref(), Some("45'+2'"));
}

#[test]
fn espn_parse_extra_time_and_two_leg_aggregate_fields() {
    let dfb = league::find_by_key("dfb_pokal").unwrap();
    let aet = espn::parse_scoreboard(ESPN_DFB_AET.as_bytes(), dfb);
    assert_eq!(aet.len(), 1);
    assert_eq!(aet[0].home, "Bayer Leverkusen");
    assert_eq!(aet[0].away, "RB Leipzig");
    assert_eq!(aet[0].status, "finished");
    assert_eq!((aet[0].score_home, aet[0].score_away), (Some(4), Some(5)));
    assert_eq!(aet[0].phase.as_deref(), Some("extra_time"));
    assert_eq!(aet[0].penalty_home, None);
    assert_eq!(aet[0].penalty_away, None);

    let lc = league::find_by_key("efl_cup").unwrap();
    let leg2 = espn::parse_scoreboard(ESPN_LEAGUE_CUP_LEG2.as_bytes(), lc);
    assert_eq!(leg2.len(), 1);
    assert_eq!(leg2[0].leg_label.as_deref(), Some("2nd Leg"));
    assert_eq!(
        (leg2[0].aggregate_home, leg2[0].aggregate_away),
        (Some(0), Some(0))
    );
    assert_eq!(leg2[0].status, "upcoming");
    assert_eq!(leg2[0].phase, None);

    // Aggregate scores are mapped by ESPN competitor id (home vs away), never computed.
    let mut root: serde_json::Value = serde_json::from_str(ESPN_LEAGUE_CUP_LEG2).unwrap();
    let comp = &mut root["events"][0]["competitions"][0];
    let home_id = comp["competitors"][0]["id"].as_str().unwrap().to_string();
    let away_id = comp["competitors"][1]["id"].as_str().unwrap().to_string();
    for entry in comp["series"]["competitors"].as_array_mut().unwrap() {
        if entry["id"].as_str() == Some(home_id.as_str()) {
            entry["aggregateScore"] = serde_json::json!(2.0);
        } else if entry["id"].as_str() == Some(away_id.as_str()) {
            entry["aggregateScore"] = serde_json::json!(1.0);
        }
    }
    let mapped = espn::parse_scoreboard(&serde_json::to_vec(&root).unwrap(), lc);
    assert_eq!(
        (mapped[0].aggregate_home, mapped[0].aggregate_away),
        (Some(2), Some(1))
    );
}

#[test]
fn merge_penalty_phase_and_aggregate_follow_espn() {
    let mut penalty_items = espn::parse_scoreboard(
        ESPN_COPPA_PENALTY.as_bytes(),
        league::find_by_key("coppa_italia").unwrap(),
    );
    let espn_pen = penalty_items.remove(0);
    let kickoff = espn_pen.kickoff_epoch;
    let mut livescore = pm(
        SOURCE_LIVESCORE,
        "coppa_italia",
        "Napoli",
        "Fiorentina",
        kickoff,
        "finished",
    );
    livescore.score_home = Some(1);
    livescore.score_away = Some(1);
    let now = kickoff + 2 * 3600;
    let merged = merge::merge_matches(vec![livescore, espn_pen], now);
    assert_eq!(merged.len(), 1);
    let m = &merged[0];
    assert_eq!(m.status, "finished");
    assert_eq!((m.score_home, m.score_away), (Some(1), Some(1)));
    assert_eq!((m.penalty_home, m.penalty_away), (Some(4), Some(5)));
    assert_eq!(m.phase.as_deref(), Some("penalties"));
    assert_eq!(m.sources, vec!["espn", "livescore"]);
    let value = serde_json::to_value(m).unwrap();
    assert_eq!(value["penaltyHome"], 4);
    assert_eq!(value["penaltyAway"], 5);
    assert_eq!(value["phase"], "penalties");
    assert_eq!(value["scoreHome"], 1);
    assert_eq!(value["scoreAway"], 1);

    let lc = league::find_by_key("efl_cup").unwrap();
    let mut leg_items = espn::parse_scoreboard(ESPN_LEAGUE_CUP_LEG2.as_bytes(), lc);
    let espn_leg = leg_items.remove(0);
    let fb_leg = pm(
        SOURCE_FOOTYBITE,
        "efl_cup",
        "Crystal Palace",
        "Liverpool",
        espn_leg.kickoff_epoch,
        "upcoming",
    );
    let merged_leg = merge::merge_matches(vec![fb_leg, espn_leg], ts("2026-12-29T16:00:00Z"));
    assert_eq!(merged_leg.len(), 1);
    assert_eq!(merged_leg[0].leg_label.as_deref(), Some("2nd Leg"));
    assert_eq!(
        (merged_leg[0].aggregate_home, merged_leg[0].aggregate_away),
        (Some(0), Some(0))
    );
    assert_eq!(merged_leg[0].phase, None);
    let value = serde_json::to_value(&merged_leg[0]).unwrap();
    assert_eq!(value["legLabel"], "2nd Leg");
    assert_eq!(value["aggregateHome"], 0);
    assert_eq!(value["aggregateAway"], 0);
}

// ---------------------------------------------------------------------------
// Multi-source streams (per-source discovery + health + ordering)
// ---------------------------------------------------------------------------

fn stream_source(id: &str, name: &str, health: Option<&str>) -> SportsStreamSource {
    SportsStreamSource {
        id: id.to_string(),
        name: name.to_string(),
        provider: "test".to_string(),
        quality_hint: None,
        health: health.map(str::to_string),
        health_reason: None,
        language: None,
        link_url: None,
        plan: None,
    }
}

#[test]
fn sources_sort_green_orange_red_unknown_by_name_then_id() {
    let mut list = vec![
        stream_source("g2", "zeta", Some("green")),
        stream_source("g1b", "alpha", Some("green")),
        stream_source("g1a", "alpha", Some("green")),
        stream_source("g0", "Alpha", Some("green")),
        stream_source("o2", "delta", Some("orange")),
        stream_source("o1", "Delta", Some("orange")),
        stream_source("o3", "Echo", Some("orange")),
        stream_source("r2", "tnt", Some("red")),
        stream_source("r1", "Sky", Some("red")),
        stream_source("u2", "beta", None),
        stream_source("u1", "Beta", None),
    ];
    sources::sort_sources(&mut list);
    let order: Vec<(&str, &str)> = list
        .iter()
        .map(|s| (s.name.as_str(), s.id.as_str()))
        .collect();
    assert_eq!(
        order,
        vec![
            ("Alpha", "g0"),
            ("alpha", "g1a"),
            ("alpha", "g1b"),
            ("zeta", "g2"),
            ("Delta", "o1"),
            ("delta", "o2"),
            ("Echo", "o3"),
            ("Sky", "r1"),
            ("tnt", "r2"),
            ("Beta", "u1"),
            ("beta", "u2"),
        ]
    );
}

#[test]
fn sources_parse_footybite_rows_and_mirror_helpers() {
    let rows = sources::parse_footybite_rows("match-1", FB_LIVE_ROWS);
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0].name, "WWE");
    assert_eq!(rows[0].provider, "footybite");
    assert_eq!(rows[0].quality_hint.as_deref(), Some("SD"));
    assert_eq!(rows[0].health, None);
    assert_eq!(
        rows[0].link_url.as_deref(),
        Some("https://creaseline.info/match-center-28-total.html")
    );
    assert!(rows[0].id.starts_with("match-1:footybite:"));
    assert_eq!(rows[1].name, "sky/sports");
    assert_eq!(rows[1].quality_hint.as_deref(), Some("HD"));
    assert_eq!(
        rows[1].link_url.as_deref(),
        Some("https://hadcrak.cfd/?match=wwe-nxt")
    );
    assert_ne!(rows[0].id, rows[1].id);
    let again = sources::parse_footybite_rows("match-1", FB_LIVE_ROWS);
    assert_eq!(
        rows.iter().map(|s| s.id.clone()).collect::<Vec<_>>(),
        again.iter().map(|s| s.id.clone()).collect::<Vec<_>>()
    );

    assert_eq!(
        sources::parse_mirror_iframe(MIRROR_KINGDOME).as_deref(),
        Some("https://kingdome.top/new-stream-embed/web713")
    );
    assert_eq!(
        sources::parse_mirror_iframe(
            r#"<iframe data-src="https://minigus.st/event/x" id="liveStreamIframe"></iframe>"#
        )
        .as_deref(),
        Some("https://minigus.st/event/x")
    );
    assert!(
        sources::parse_mirror_iframe("<iframe src=\"https://other.example/x\"></iframe>").is_none()
    );
    assert_eq!(
        sources::derive_kingdome_playlist("https://kingdome.top/new-stream-embed/web713")
            .as_deref(),
        Some("https://dovomin.cyou/web713?x=.m3u8")
    );
    assert!(sources::derive_kingdome_playlist("https://other.example/embed/web713").is_none());
    assert_eq!(
        sources::mirror_path_from_footybite_url(
            "https://footybite.gd/Tottenham-Hotspur-vs-Brighton-&-Hove-Albion/81455"
        )
        .as_deref(),
        Some("/Tottenham-Hotspur-vs-Brighton-&-Hove-Albion/81455")
    );
    assert!(
        sources::mirror_path_from_footybite_url("https://footybite.gd/date/tomorrow").is_none()
    );
}

#[tokio::test]
async fn sources_prelive_no_url_and_errors() {
    let now = ts("2026-12-29T16:00:00Z");
    let match_url = "https://footybite.gd/Tottenham-Hotspur-vs-Brighton-&-Hove-Albion/81455";
    let transport = ScriptedTransport::new(&[(match_url, Reply::Ok(200, FB_PRELIVE.to_string()))]);

    let result = sources::list_sources_with(&transport, now, "m1", Some(match_url))
        .await
        .expect("pre-live page ok");
    assert_eq!(result.match_id, "m1");
    assert_eq!(result.state, "pre_live");
    assert!(result.sources.is_empty());
    assert_eq!(result.checked_at, "2026-12-29T16:00:00Z");

    let result = sources::list_sources_with(&transport, now, "m1", None)
        .await
        .expect("no stream page is not an error");
    assert_eq!(result.state, "unavailable");
    assert!(result.sources.is_empty());

    let error = sources::list_sources_with(
        &transport,
        now,
        "m1",
        Some("https://footybite.gd/Missing/1"),
    )
    .await
    .expect_err("404 must fail");
    assert_eq!(error.code, ErrorCode::ProviderFailed);
    assert!(error.detail.contains("404"));

    let error = sources::list_sources_with(&transport, now, "m1", Some("https://evil.example/1/2"))
        .await
        .expect_err("invalid host");
    assert_eq!(error.code, ErrorCode::InvalidInput);

    let error = sources::list_sources_with(&transport, now, "  ", Some(match_url))
        .await
        .expect_err("empty match id");
    assert_eq!(error.code, ErrorCode::InvalidInput);
}

#[tokio::test]
async fn sources_discover_rows_and_mirrors_with_independent_health() {
    let now = ts("2026-12-29T16:00:00Z");
    let match_url = "https://footybite.gd/Test-vs-Live/90010";
    let page = r#"<html><body>
      <div class="fb-stream-row" onclick="view(1)">
        <input type="hidden" value="https://direct.example/live.m3u8" id="linkk1">
        <span class="fb-streamer-name">User</span>
        <span class="fb-m-tag channel">TNT Sports</span>
        <span class="fb-m-tag">HD</span>
      </div>
      <div class="fb-stream-row" onclick="view(2)">
        <input type="hidden" value="https://mirror.example/embed/abc" id="linkk2">
        <span class="fb-m-tag channel">Sky Sports PL</span>
        <span class="fb-m-tag">HD</span>
      </div>
    </body></html>"#;
    let green_master =
        "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=8000000,RESOLUTION=1920x1080\nv.m3u8\n";
    let media = "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\ns.ts\n";
    let orange_master =
        "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720\nv720.m3u8\n";
    let mirror_king = MIRROR_KINGDOME.to_string();
    let mirror_minigus = r#"<html><iframe id="liveStreamIframe" src="https://minigus.st/event/m-test-1229"></iframe></html>"#.to_string();
    let mirror_weak = r#"<html><iframe id="liveStreamIframe" data-src="https://weak.footybite.info.pl/frame/espn-1?source=0"></iframe></html>"#.to_string();
    let weak_page = r#"<html><body><iframe src="https://clapperlatest.universaltokenforall.st/frame/espn-1?source=0"></iframe></body></html>"#.to_string();
    let clapper_page = r#"<script id="player-options" type="application/json">{"source":"https://hlslatest.universaltokenforall.st/live/espn-1/index.m3u8"}</script>"#.to_string();
    let routes = [
        (match_url, Reply::Ok(200, page.to_string())),
        (
            "https://direct.example/live.m3u8",
            Reply::Ok(200, green_master.to_string()),
        ),
        (
            "https://direct.example/v.m3u8",
            Reply::Ok(200, media.to_string()),
        ),
        (
            "https://direct.example/s.ts",
            Reply::Ok(200, "segment".to_string()),
        ),
        (
            "https://mirror.example/embed/abc",
            Reply::Ok(
                200,
                r#"<html><script>var src='https://cdn.example/live/720.m3u8';</script></html>"#
                    .to_string(),
            ),
        ),
        (
            "https://cdn.example/live/720.m3u8",
            Reply::Ok(200, orange_master.to_string()),
        ),
        (
            "https://cdn.example/live/v720.m3u8",
            Reply::Ok(200, media.to_string()),
        ),
        (
            "https://cdn.example/live/s.ts",
            Reply::Ok(200, "seg".to_string()),
        ),
        (
            "https://live.totalsportek10.com/Test-vs-Live/90010",
            Reply::Ok(200, mirror_king),
        ),
        (
            "https://dovomin.cyou/web713?x=.m3u8",
            Reply::Ok(200, green_master.to_string()),
        ),
        (
            "https://dovomin.cyou/v.m3u8",
            Reply::Ok(
                200,
                "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\nd.ts\n".to_string(),
            ),
        ),
        (
            "https://dovomin.cyou/d.ts",
            Reply::Ok(200, "kseg".to_string()),
        ),
        (
            "https://live2.totalsportek10.com/Test-vs-Live/90010",
            Reply::Ok(200, mirror_minigus),
        ),
        (
            "https://live3.totalsportek10.com/Test-vs-Live/90010",
            Reply::Ok(200, mirror_weak),
        ),
        (
            "https://weak.footybite.info.pl/frame/espn-1?source=0",
            Reply::Ok(200, weak_page),
        ),
        (
            "https://clapperlatest.universaltokenforall.st/frame/espn-1?source=0",
            Reply::Ok(200, clapper_page),
        ),
        (
            "https://hlslatest.universaltokenforall.st/live/espn-1/index.m3u8",
            Reply::Ok(404, "Event is scheduled".to_string()),
        ),
    ];
    let transport = ScriptedTransport::new(&routes);
    let result = sources::list_sources_with(&transport, now, "match-9", Some(match_url))
        .await
        .expect("sources");
    assert_eq!(result.state, "available");
    let summary: Vec<(&str, &str, Option<&str>, Option<&str>)> = result
        .sources
        .iter()
        .map(|s| {
            (
                s.name.as_str(),
                s.provider.as_str(),
                s.health.as_deref(),
                s.health_reason.as_deref(),
            )
        })
        .collect();
    assert_eq!(
        summary,
        vec![
            (
                "Kingdome (web713)",
                "kingdome",
                Some("green"),
                Some("stable_hd")
            ),
            ("TNT Sports", "footybite", Some("green"), Some("stable_hd")),
            (
                "Sky Sports PL",
                "footybite",
                Some("orange"),
                Some("low_resolution")
            ),
            ("Clapper", "clapper", Some("red"), Some("not_found")),
            (
                "Minigus",
                "minigus",
                Some("red"),
                Some("unresolved_provider")
            ),
        ]
    );
    let tnt = result
        .sources
        .iter()
        .find(|s| s.name == "TNT Sports")
        .unwrap();
    assert_eq!(tnt.quality_hint.as_deref(), Some("HD"));
    assert!(tnt.id.starts_with("match-9:footybite:"));
    let calls = transport.called_urls();
    assert!(calls.iter().any(|u| u.contains("clapperlatest")));
    assert!(calls.iter().any(|u| u.contains("hlslatest")));

    // Deterministic ids/order across a fresh run.
    let transport2 = ScriptedTransport::new(&routes);
    let again = sources::list_sources_with(&transport2, now, "match-9", Some(match_url))
        .await
        .expect("sources again");
    assert_eq!(again, result);

    // DTO serialization: internal link_url never leaks to the frontend.
    let value = serde_json::to_value(&result).unwrap();
    assert_eq!(value["matchId"], "match-9");
    assert_eq!(value["state"], "available");
    assert_eq!(value["checkedAt"], "2026-12-29T16:00:00Z");
    let tnt_json = serde_json::to_value(tnt).unwrap();
    assert_eq!(tnt_json["provider"], "footybite");
    assert_eq!(tnt_json["qualityHint"], "HD");
    assert_eq!(tnt_json["health"], "green");
    assert_eq!(tnt_json["healthReason"], "stable_hd");
    assert!(tnt_json.get("linkUrl").is_none());
    assert!(tnt_json.get("link_url").is_none());
    assert!(value["sources"][0].get("linkUrl").is_none());
}

// ---------------------------------------------------------------------------
// Live sports registry + open-stream preparation (Slice Sports-C1)
// ---------------------------------------------------------------------------

#[test]
fn sanitize_match_sources_registers_opaque_live_sources_and_hides_upstream() {
    let mut source =
        stream_source("m-live:footybite:abc", "TNT Sports", Some("green"));
    source.provider = "footybite".to_string();
    source.quality_hint = Some("HD".to_string());
    source.health_reason = Some("stable_hd".to_string());
    source.name = "TNT Sports https://evil.example/page".to_string();
    source.link_url = Some("https://secret.example/live.m3u8".to_string());
    source.plan = Some(crate::source_registry::SportsSourcePlan::Hls {
        url: "https://secret.example/live.m3u8".to_string(),
        referer: None,
    });
    let result = super::commands::sanitize_match_sources(SportsMatchSources {
        match_id: "match-live-1".to_string(),
        state: "available".to_string(),
        sources: vec![source],
        checked_at: "2026-12-29T16:00:00Z".to_string(),
    });
    let sanitized = &result.sources[0];
    assert!(crate::source_registry::is_canonical_opaque_id(
        "ss_",
        &sanitized.id
    ));
    assert!(!sanitized.id.contains("m-live"));
    assert_eq!(sanitized.provider, "sports-source-2");
    assert!(!sanitized.name.contains("evil.example"));
    assert!(!sanitized
        .health_reason
        .as_deref()
        .unwrap_or_default()
        .contains("evil.example"));
    assert_eq!(sanitized.link_url, None);
    let json = serde_json::to_string(&result).unwrap();
    assert!(!json.contains("secret.example"));
    assert!(!json.contains("evil.example"));
    let record = crate::source_registry::sports_source_lookup(&sanitized.id)
        .expect("sanitized source must be registered");
    assert_eq!(record.match_id, "match-live-1");
    assert_eq!(record.internal_id, "m-live:footybite:abc");
    assert_eq!(
        record.plan,
        Some(crate::source_registry::SportsSourcePlan::Hls {
            url: "https://secret.example/live.m3u8".to_string(),
            referer: None,
        })
    );
}

#[test]
fn sports_open_lookup_rejects_red_source_mismatch_and_unknown_ids() {
    let record = crate::source_registry::SportsSourceRecord {
        match_id: "match-red".to_string(),
        internal_id: "match-red:footybite:red".to_string(),
        name: "Red".to_string(),
        provider: "sports-source-2".to_string(),
        quality_hint: None,
        health: Some("red".to_string()),
        health_reason: Some("not_found".to_string()),
        language: Some("vi".to_string()),
        plan: Some(crate::source_registry::SportsSourcePlan::Hls {
            url: "https://secret.example/live.m3u8".to_string(),
            referer: None,
        }),
    };
    let red_id = crate::source_registry::register_sports_source(record);
    let error = super::commands::lookup_sports_source_for_open("match-red", &red_id)
        .expect_err("red source must fail clearly");
    assert!(error.contains("source_unavailable"), "{error}");
    assert!(error.contains("not_found"), "{error}");
    assert!(!error.contains("secret.example"));

    let green_record = crate::source_registry::SportsSourceRecord {
        match_id: "match-green".to_string(),
        internal_id: "match-green:footybite:green".to_string(),
        name: "Green".to_string(),
        provider: "sports-source-2".to_string(),
        quality_hint: Some("HD".to_string()),
        health: Some("green".to_string()),
        health_reason: Some("stable_hd".to_string()),
        language: Some("vi".to_string()),
        plan: Some(crate::source_registry::SportsSourcePlan::Hls {
            url: "https://secret.example/live.m3u8".to_string(),
            referer: None,
        }),
    };
    let green_id = crate::source_registry::register_sports_source(green_record.clone());
    assert_eq!(
        super::commands::lookup_sports_source_for_open("match-green", &green_id),
        Ok(green_record)
    );

    let mismatch = super::commands::lookup_sports_source_for_open("match-other", &green_id)
        .expect_err("source/match mismatch");
    assert!(mismatch.contains("invalid_input"), "{mismatch}");
    let malformed = super::commands::lookup_sports_source_for_open("match-green", "not-an-id")
        .expect_err("malformed id");
    assert!(malformed.contains("invalid_input"), "{malformed}");
    let unknown = super::commands::lookup_sports_source_for_open(
        "match-green",
        "ss_ffffffffffffffffffffffff",
    )
    .expect_err("unknown id");
    assert!(unknown.contains("source_unavailable"), "{unknown}");
}

#[tokio::test]
async fn resolve_plan_fresh_refollows_page_and_rejects_dead_source() {
    let page_url = "https://mirror.example/embed/abc";
    let hls_url = "https://cdn.example/live/index.m3u8";
    let transport = ScriptedTransport::new(&[(
        page_url,
        Reply::Ok(
            200,
            format!(
                r#"<html><script>var src='{hls_url}';</script></html>"#
            ),
        ),
    )]);
    let plan = crate::source_registry::SportsSourcePlan::FollowPage {
        url: page_url.to_string(),
        referer: Some("https://mirror.example/watch".to_string()),
    };
    let resolved = super::sources::resolve_plan_fresh(&transport, &plan)
        .await
        .expect("fresh resolve");
    assert_eq!(resolved.url, hls_url);
    assert_eq!(resolved.referer.as_deref(), Some("https://mirror.example"));

    let direct = crate::source_registry::SportsSourcePlan::Hls {
        url: hls_url.to_string(),
        referer: Some("https://ref.example".to_string()),
    };
    let resolved = super::sources::resolve_plan_fresh(&transport, &direct)
        .await
        .expect("direct hls plan");
    assert_eq!(resolved.url, hls_url);
    assert_eq!(resolved.referer.as_deref(), Some("https://ref.example"));

    let dead = ScriptedTransport::new(&[]);
    let missing = crate::source_registry::SportsSourcePlan::FollowPage {
        url: page_url.to_string(),
        referer: None,
    };
    let error = super::sources::resolve_plan_fresh(&dead, &missing)
        .await
        .expect_err("dead page must fail");
    assert_eq!(error.code, ErrorCode::ProviderFailed);
    assert!(!error.detail.contains(page_url));
}

// ---------------------------------------------------------------------------
// Ignored live tests (run manually with `--ignored --nocapture`)
// ---------------------------------------------------------------------------

fn count_by_league(matches: &[SportsMatch]) -> Vec<(String, usize)> {
    league::LEAGUES
        .iter()
        .map(|def| {
            (
                def.key.to_string(),
                matches.iter().filter(|m| m.league_key == def.key).count(),
            )
        })
        .collect()
}

#[tokio::test]
#[ignore = "hits live ESPN public API"]
async fn live_espn_finished_lookback_matches() {
    let transport = client::ReqwestTransport::new().expect("client");
    let now = time::now_epoch();
    let started = Instant::now();
    let espn_items = espn::fetch(&transport, now).await.expect("live espn fetch");
    let result =
        build_list_result(vec![(SOURCE_ESPN, Ok(espn_items))], now).expect("live espn merge");
    println!(
        "LIVE espn lookback at {} epoch={} elapsed={:?} matches={}",
        time::format_iso_utc(now),
        now,
        started.elapsed(),
        result.matches.len()
    );
    let targets = [
        ("Hull City", "Leeds United", Some((0u32, 5u32)), "finished"),
        (
            "Tottenham Hotspur",
            "Brighton & Hove Albion",
            Some((1, 1)),
            "finished",
        ),
        ("Everton", "Manchester City", Some((0, 0)), "finished"),
        ("Coventry City", "Brentford", None, "upcoming"),
    ];
    for (home, away, expected_score, expected_status) in targets {
        let found = result
            .matches
            .iter()
            .find(|m| m.home_team == home && m.away_team == away);
        match found {
            Some(m) => {
                println!(
                    "  LIVE {} vs {} | kickoff={} | status={} | score={:?}-{:?} | id={} | estEnd={:?}",
                    m.home_team,
                    m.away_team,
                    m.kickoff_utc,
                    m.status,
                    m.score_home,
                    m.score_away,
                    m.id,
                    m.estimated_ended_at_utc
                );
                assert_eq!(m.status, expected_status, "{home} vs {away} status");
                if let Some((sh, sa)) = expected_score {
                    assert_eq!((m.score_home, m.score_away), (Some(sh), Some(sa)));
                }
            }
            None => {
                println!("  LIVE {home} vs {away} | NOT IN LIST");
                panic!("expected live match {home} vs {away} in merged list");
            }
        }
    }
}

#[tokio::test]
#[ignore = "hits live ESPN / footybite.gd / livescore public API"]
async fn live_list_matches() {
    let transport = client::ReqwestTransport::new().expect("client");
    let now = time::now_epoch();
    let started = Instant::now();
    let outcomes = super::providers::fetch_all(&transport, now).await;
    let elapsed = started.elapsed();
    println!(
        "LIVE probe at {} (epoch {}) elapsed {:?}",
        time::format_iso_utc(now),
        now,
        elapsed
    );
    for (source, outcome) in &outcomes {
        match outcome {
            Ok(items) => println!("  provider {source}: OK items={}", items.len()),
            Err(error) => println!("  provider {source}: ERR {error}"),
        }
    }
    let result = build_list_result(
        outcomes
            .iter()
            .map(|(source, outcome)| {
                (
                    *source,
                    match outcome {
                        Ok(items) => Ok(items.clone()),
                        Err(error) => Err(error.clone()),
                    },
                )
            })
            .collect(),
        now,
    )
    .expect("at least one live provider works");
    println!(
        "TOTAL matches={} sourcesOk={:?} sourcesFailed={:?}",
        result.matches.len(),
        result.sources_ok,
        result
            .sources_failed
            .iter()
            .map(|f| format!("{}:{}", f.source, f.code.clone().unwrap_or_default()))
            .collect::<Vec<_>>()
    );
    for (key, count) in count_by_league(&result.matches) {
        println!("  league {key:22} matches={count}");
    }
    for m in result.matches.iter().take(12) {
        println!(
            "  sample {} | {} | {} | {} | clock={:?} score={:?}-{:?} sources={:?} fb={:?}",
            m.kickoff_utc,
            m.league_key,
            m.title,
            m.status,
            m.clock,
            m.score_home,
            m.score_away,
            m.sources,
            m.footybite_url
        );
    }
    assert!(result.sources_ok.iter().any(|s| s == "espn"));
    assert!(!result.matches.is_empty());
}

#[tokio::test]
#[ignore = "hits live ESPN / footybite.gd / livescore public API"]
async fn live_provider_probes() {
    let transport = client::ReqwestTransport::new().expect("client");
    let now = time::now_epoch();
    let started = Instant::now();
    let espn_result = espn::fetch(&transport, now).await;
    println!(
        "LIVE provider espn elapsed={:?} result={}",
        started.elapsed(),
        describe_outcome(&espn_result)
    );
    let started = Instant::now();
    let fb_result = footybite::fetch(&transport, now).await;
    println!(
        "LIVE provider footybite elapsed={:?} result={}",
        started.elapsed(),
        describe_outcome(&fb_result)
    );
    let started = Instant::now();
    let ls_result = livescore::fetch(&transport, now).await;
    println!(
        "LIVE provider livescore elapsed={:?} result={}",
        started.elapsed(),
        describe_outcome(&ls_result)
    );
    for (name, outcome) in [
        ("espn", &espn_result),
        ("footybite", &fb_result),
        ("livescore", &ls_result),
    ] {
        if let Ok(items) = outcome {
            let mut by_league: HashMap<&str, usize> = HashMap::new();
            for item in items {
                *by_league.entry(item.league_key).or_insert(0) += 1;
            }
            let mut pairs: Vec<_> = by_league.into_iter().collect();
            pairs.sort();
            println!("  {name} league counts: {pairs:?}");
            for item in items.iter().take(3) {
                println!(
                    "  {name} sample {} | {} | {} vs {} | {}",
                    time::format_iso_utc(item.kickoff_epoch),
                    item.league_key,
                    item.home,
                    item.away,
                    item.status
                );
            }
        }
    }
    assert!(espn_result.is_ok());
}

fn describe_outcome<T>(outcome: &Result<Vec<T>, SportsError>) -> String {
    match outcome {
        Ok(items) => format!("OK items={}", items.len()),
        Err(error) => format!("ERR {error}"),
    }
}

#[tokio::test]
#[ignore = "hits live footybite.gd match page"]
async fn live_probe_health_prelive() {
    let transport = client::ReqwestTransport::new().expect("client");
    let now = time::now_epoch();
    let url = "https://footybite.gd/Tottenham-Hotspur-vs-Brighton-&-Hove-Albion/81455";
    let health = health::probe_matches_with(&transport, now, "live-probe-81455", Some(url)).await;
    println!(
        "LIVE health probe at {} => state={} reason={} checkedAt={}",
        time::format_iso_utc(now),
        health.state,
        health.reason,
        health.checked_at
    );
    assert!(health.state == "red" || health.state == "green" || health.state == "orange");
}

#[tokio::test]
#[ignore = "hits live footybite.gd match page + totalsportek mirrors + provider endpoints"]
async fn live_match_sources_probe() {
    let transport = client::ReqwestTransport::new().expect("client");
    let now = time::now_epoch();
    let url = "https://footybite.gd/Tottenham-Hotspur-vs-Brighton-&-Hove-Albion/81455";
    let started = Instant::now();
    let result = sources::list_sources_with(&transport, now, "live-match-81455", Some(url))
        .await
        .expect("live match sources");
    println!(
        "LIVE match_sources at {} elapsed={:?} state={} count={}",
        time::format_iso_utc(now),
        started.elapsed(),
        result.state,
        result.sources.len()
    );
    for source in &result.sources {
        println!(
            "  source name={:?} provider={} quality={:?} health={:?} reason={:?} id={}",
            source.name,
            source.provider,
            source.quality_hint,
            source.health,
            source.health_reason,
            source.id
        );
    }
    let ranks: Vec<u8> = result
        .sources
        .iter()
        .map(|s| match s.health.as_deref() {
            Some("green") => 0,
            Some("orange") => 1,
            Some("red") => 2,
            _ => 3,
        })
        .collect();
    assert!(ranks.windows(2).all(|pair| pair[0] <= pair[1]));
    assert!(matches!(result.state.as_str(), "available" | "pre_live"));
    if result.state == "available" {
        assert!(!result.sources.is_empty());
    }
}

// ---------------------------------------------------------------------------
// Team identity (badge / flag) fields
// ---------------------------------------------------------------------------

#[test]
fn espn_parse_team_identity_logos_ids_abbr_and_kind() {
    let def = league::find_by_key("epl").unwrap();
    let parsed = espn::parse_scoreboard(ESPN_EPL_FINISHED.as_bytes(), def);
    let hull = parsed
        .iter()
        .find(|m| m.home == "Hull City")
        .expect("Hull City");
    assert_eq!(hull.home_team_id.as_deref(), Some("306"));
    assert_eq!(hull.home_team_abbr.as_deref(), Some("HUL"));
    assert_eq!(
        hull.home_team_logo.as_deref(),
        Some("https://a.espncdn.com/i/teamlogos/soccer/500/306.png")
    );
    assert_eq!(hull.home_team_kind.as_deref(), Some("club"));
    assert_eq!(hull.away_team_id.as_deref(), Some("357"));
    assert_eq!(hull.away_team_abbr.as_deref(), Some("LEE"));
    assert_eq!(
        hull.away_team_logo.as_deref(),
        Some("https://a.espncdn.com/i/teamlogos/soccer/500/357.png")
    );
    assert_eq!(hull.away_team_kind.as_deref(), Some("club"));

    let now = ts("2026-12-29T16:00:00Z");
    let merged = merge::merge_matches(parsed, now);
    let hull_match = merged
        .iter()
        .find(|m| m.home_team == "Hull City")
        .expect("merged Hull City");
    assert_eq!(
        hull_match.home_team_logo.as_deref(),
        Some("https://a.espncdn.com/i/teamlogos/soccer/500/306.png")
    );
    assert_eq!(
        hull_match.footybite_url.as_deref(),
        None,
        "ESPN fixture has no footybite page"
    );
    let value = serde_json::to_value(hull_match).unwrap();
    assert_eq!(value["homeTeamId"], "306");
    assert_eq!(value["homeTeamAbbr"], "HUL");
    assert!(value.get("homeTeamLogo").is_none());
    assert!(value.get("awayTeamLogo").is_none());
    assert!(value.get("footybiteUrl").is_none());
    assert_eq!(value["homeTeamKind"], "club");
    assert_eq!(value["awayTeamId"], "357");
    assert_eq!(value["awayTeamAbbr"], "LEE");
    assert_eq!(value["awayTeamKind"], "club");
}

#[test]
fn espn_parse_national_team_logos_are_flags() {
    let def = league::find_by_key("intl_friendly").unwrap();
    let parsed = espn::parse_scoreboard(ESPN_NATIONAL_FRIENDLY.as_bytes(), def);
    assert_eq!(parsed.len(), 1);
    let m = &parsed[0];
    assert_eq!(m.home, "Suriname");
    assert_eq!(m.away, "Eswatini");
    assert_eq!(m.home_team_kind.as_deref(), Some("national"));
    assert_eq!(m.away_team_kind.as_deref(), Some("national"));
    assert_eq!(
        m.home_team_logo.as_deref(),
        Some("https://a.espncdn.com/i/teamlogos/countries/500/sur.png")
    );
    assert_eq!(
        m.away_team_logo.as_deref(),
        Some("https://a.espncdn.com/i/teamlogos/countries/500/swz.png")
    );
    assert_eq!(m.home_team_id.as_deref(), Some("2664"));
    assert_eq!(m.away_team_id.as_deref(), Some("6686"));
    assert_eq!(m.home_team_abbr.as_deref(), Some("SUR"));
    assert_eq!(m.away_team_abbr.as_deref(), Some("SWZ"));

    let merged = merge::merge_matches(parsed, ts("2026-11-15T12:00:00Z"));
    assert_eq!(merged.len(), 1);
    assert_eq!(merged[0].home_team_kind.as_deref(), Some("national"));
    assert_eq!(merged[0].away_team_kind.as_deref(), Some("national"));
}

#[test]
fn livescore_parse_team_identity_from_team_objects() {
    let matches = livescore::parse_day(LS_TODAY.as_bytes());
    let hull = matches
        .iter()
        .find(|m| m.home == "Hull City")
        .expect("hull");
    assert_eq!(hull.home_team_id.as_deref(), Some("2871"));
    assert_eq!(hull.home_team_abbr.as_deref(), Some("HUL"));
    assert_eq!(
        hull.home_team_logo.as_deref(),
        Some("https://storage.livescore.com/images/team/medium/enet/8667.png")
    );
    assert_eq!(hull.home_team_kind, None);
    assert_eq!(hull.away_team_id.as_deref(), Some("3143"));
    assert_eq!(hull.away_team_abbr.as_deref(), Some("LEE"));
    assert_eq!(
        hull.away_team_logo.as_deref(),
        Some("https://storage.livescore.com/images/team/medium/enet/8463.png")
    );

    let spurs = matches
        .iter()
        .find(|m| m.home == "Tottenham Hotspur")
        .expect("spurs");
    assert_eq!(
        spurs.home_team_logo.as_deref(),
        Some(
            "https://storage.livescore.com/images/team/medium/teambadge/tottenham-hotspur-2024.png"
        )
    );

    // Unsafe/absolute Img paths never become a logo URL.
    let bad = r#"{
      "Stages": [{
        "Snm": "Premier League", "Cnm": "England", "CompN": "Premier League",
        "Events": [
          {"Eps":"NS","Esd":"20261229150000",
           "T1":[{"Nm":"Arsenal","ID":"1","Abr":"ARS","Img":"https://evil.example/x.png"}],
           "T2":[{"Nm":"Chelsea","ID":"2","Abr":"CHE","Img":"../secret.png"}]}
        ]
      }]
    }"#;
    let bad_matches = livescore::parse_day(bad.as_bytes());
    assert_eq!(bad_matches.len(), 1);
    assert_eq!(bad_matches[0].home_team_logo, None);
    assert_eq!(bad_matches[0].away_team_logo, None);
    assert_eq!(bad_matches[0].home_team_id.as_deref(), Some("1"));
    assert_eq!(bad_matches[0].home_team_abbr.as_deref(), Some("ARS"));
}

#[test]
fn footybite_has_no_team_identity_fields() {
    let fb = footybite_spurs();
    assert_eq!(fb.home_team_id, None);
    assert_eq!(fb.home_team_abbr, None);
    assert_eq!(fb.home_team_logo, None);
    assert_eq!(fb.home_team_kind, None);
    assert_eq!(fb.away_team_logo, None);
}

#[test]
fn merge_team_identity_prefers_canonical_and_fills_from_members() {
    let now = ts("2026-12-29T16:00:00Z");
    let mut espn_m = espn_spurs();
    // Simulate an ESPN team entry missing identity fields: Livescore fills them.
    espn_m.home_team_logo = None;
    espn_m.home_team_kind = None;
    espn_m.away_team_abbr = None;
    espn_m.away_team_logo = None;
    espn_m.away_team_kind = None;
    let mut ls_m = pm(
        SOURCE_LIVESCORE,
        "epl",
        "Tottenham Hotspur",
        "Brighton",
        TOTTENHAM_KICKOFF,
        "upcoming",
    );
    ls_m.home_team_id = Some("3339".to_string());
    ls_m.home_team_abbr = Some("TOT".to_string());
    ls_m.home_team_logo = Some(
        "https://storage.livescore.com/images/team/medium/teambadge/tottenham-hotspur-2024.png"
            .to_string(),
    );
    ls_m.away_team_id = Some("331".to_string());
    ls_m.away_team_abbr = Some("BHA".to_string());
    ls_m.away_team_logo =
        Some("https://storage.livescore.com/images/team/medium/enet/331.png".to_string());

    let merged = merge::merge_matches(vec![ls_m, espn_m], now);
    assert_eq!(merged.len(), 1);
    let m = &merged[0];
    // Canonical ESPN identity wins where present.
    assert_eq!(m.home_team_id.as_deref(), Some("367"));
    assert_eq!(m.home_team_abbr.as_deref(), Some("TOT"));
    // Missing canonical logo/kind falls back to the next ranked member.
    assert_eq!(
        m.home_team_logo.as_deref(),
        Some(
            "https://storage.livescore.com/images/team/medium/teambadge/tottenham-hotspur-2024.png"
        )
    );
    assert_eq!(m.home_team_kind, None);
    assert_eq!(m.away_team_id.as_deref(), Some("331"));
    assert_eq!(m.away_team_abbr.as_deref(), Some("BHA"));
    assert_eq!(
        m.away_team_logo.as_deref(),
        Some("https://storage.livescore.com/images/team/medium/enet/331.png")
    );
    assert_eq!(m.away_team_kind, None);
}

#[tokio::test]
#[ignore = "hits live ESPN / livescore public APIs"]
async fn live_team_logo_coverage_probe() {
    let transport = client::ReqwestTransport::new().expect("client");
    let now = time::now_epoch();
    let espn_items = espn::fetch(&transport, now).await.expect("live espn fetch");
    let ls_items = livescore::fetch(&transport, now)
        .await
        .expect("live livescore fetch");
    let espn_merged =
        build_list_result(vec![(SOURCE_ESPN, Ok(espn_items))], now).expect("espn merge");
    let ls_merged =
        build_list_result(vec![(SOURCE_LIVESCORE, Ok(ls_items))], now).expect("livescore merge");
    let both = |m: &SportsMatch| m.home_team_logo.is_some() && m.away_team_logo.is_some();
    let espn_with = espn_merged.matches.iter().filter(|m| both(m)).count();
    let ls_with = ls_merged.matches.iter().filter(|m| both(m)).count();
    println!(
        "LIVE logo coverage at {}: espn {}/{} both-team logos, livescore {}/{} both-team logos",
        time::format_iso_utc(now),
        espn_with,
        espn_merged.matches.len(),
        ls_with,
        ls_merged.matches.len()
    );
    for m in &espn_merged.matches {
        println!(
            "  ESPN {} vs {} | kind={:?}/{:?} | homeLogo={:?} | awayLogo={:?}",
            m.home_team,
            m.away_team,
            m.home_team_kind,
            m.away_team_kind,
            m.home_team_logo,
            m.away_team_logo
        );
    }
    for m in ls_merged.matches.iter().take(6) {
        println!(
            "  LS {} vs {} | homeLogo={:?} | awayLogo={:?}",
            m.home_team, m.away_team, m.home_team_logo, m.away_team_logo
        );
    }
    assert!(espn_with > 0, "expected live ESPN matches with team logos");
    assert!(
        ls_with > 0,
        "expected live Livescore matches with team logos"
    );

    // Verify a few provider logo URLs still hotlink (200) without Referer.
    let sample_urls: Vec<String> = espn_merged
        .matches
        .iter()
        .flat_map(|m| [m.home_team_logo.clone(), m.away_team_logo.clone()])
        .flatten()
        .chain(
            ls_merged
                .matches
                .iter()
                .flat_map(|m| [m.home_team_logo.clone(), m.away_team_logo.clone()])
                .flatten(),
        )
        .collect();
    for url in sample_urls.iter().take(8) {
        let req = HttpRequest::get(url.clone());
        let response = client::send_with_retry(&transport, &req, client::RetryPolicy::PROBE)
            .await
            .expect("logo fetch");
        println!("  HEADLINE logo HTTP {} {}", response.status, url);
        assert_eq!(response.status, 200, "logo url {url}");
    }
}

//! ESPN scoreboard provider (primary source for status/clock/score).
//!
//! For each tracked competition the provider asks ESPN's public core calendar
//! (`seasons/{year}/types/1/calendar/ondays`) for match dates, caches those
//! dates in-process for 6 hours, then fetches the daily scoreboard
//! (`?dates=YYYYMMDD`) for every date inside the lookback + 7-day window plus
//! the next upcoming matchday (up to 200 days out, so UCL/domestic cups/far
//! internationals are still listed). Competitions without a usable calendar
//! fall back to the default scoreboard endpoint plus yesterday's daily
//! scoreboard so matches finished just before UTC midnight are not lost.

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex, OnceLock};

use futures_util::future::join_all;
use serde_json::Value;

use crate::sports::client::{
    self, HttpRequest, HttpResponse, RetryPolicy, SportsTransport, TransportError,
    TransportErrorKind,
};
use crate::sports::error::{ErrorCode, SportsError};
use crate::sports::league::{self, LeagueDef};
use crate::sports::time;
use crate::sports::types::{ProviderMatch, SOURCE_ESPN};

const ESPN_SITE_BASE: &str = "https://site.api.espn.com/apis/site/v2/sports/soccer";
const ESPN_CORE_BASE: &str = "https://sports.core.api.espn.com/v2/sports/soccer/leagues";
const WINDOW_DAYS: i64 = 7;
/// Previous UTC day is included so matches that finished late yesterday are
/// still fetched after UTC midnight (the app's local day may be ahead).
const LOOKBACK_DAYS: i64 = 1;
const NEXT_MATCHDAY_HORIZON_DAYS: i64 = 200;
const MAX_TARGET_DATES: usize = 12;
const MAX_CONCURRENCY: usize = 8;
const ONDAYS_CACHE_TTL_SECS: i64 = 6 * 60 * 60;

#[derive(Clone)]
struct CachedOndays {
    fetched_at: i64,
    dates: Vec<i64>,
}

static ONDAYS_CACHE: OnceLock<Mutex<HashMap<(&'static str, i64), CachedOndays>>> = OnceLock::new();

fn ondays_cache() -> &'static Mutex<HashMap<(&'static str, i64), CachedOndays>> {
    ONDAYS_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn cached_ondays(key: &'static str, season: i64, now_epoch: i64) -> Option<Vec<i64>> {
    let guard = ondays_cache().lock().unwrap_or_else(|p| p.into_inner());
    let entry = guard.get(&(key, season))?;
    let age = now_epoch.saturating_sub(entry.fetched_at);
    if age >= 0 && age < ONDAYS_CACHE_TTL_SECS {
        Some(entry.dates.clone())
    } else {
        None
    }
}

fn store_ondays(key: &'static str, season: i64, now_epoch: i64, dates: Vec<i64>) {
    let mut guard = ondays_cache().lock().unwrap_or_else(|p| p.into_inner());
    guard.insert(
        (key, season),
        CachedOndays {
            fetched_at: now_epoch,
            dates,
        },
    );
}

fn ondays_url(def: &LeagueDef, season: i64) -> String {
    format!(
        "{ESPN_CORE_BASE}/{}/seasons/{season}/types/1/calendar/ondays?lang=en&region=us",
        def.espn_code
    )
}

fn default_scoreboard_url(def: &LeagueDef) -> String {
    format!("{ESPN_SITE_BASE}/{}/scoreboard", def.espn_code)
}

fn daily_scoreboard_url(def: &LeagueDef, day_epoch: i64) -> String {
    format!(
        "{ESPN_SITE_BASE}/{}/scoreboard?dates={}",
        def.espn_code,
        time::format_compact_date(day_epoch)
    )
}

async fn fetch_ondays(
    transport: &dyn SportsTransport,
    def: &'static LeagueDef,
    season: i64,
    now_epoch: i64,
) -> Vec<i64> {
    if let Some(dates) = cached_ondays(def.key, season, now_epoch) {
        return dates;
    }
    let url = ondays_url(def, season);
    let req = HttpRequest::get(url.clone()).header("Accept", "application/json");
    let dates = match client::send_with_retry(transport, &req, RetryPolicy::PRODUCTION).await {
        Ok(response) if response.is_success() => extract_ondays_dates(&response.body),
        Ok(response) if response.status == 404 => Vec::new(),
        Ok(response) => {
            log::warn!(
                "[{}] fixtures calendar HTTP {} (http-status)",
                crate::log_redaction::ALIAS_SPORTS_SOURCE_1,
                response.status
            );
            Vec::new()
        }
        Err(error) => {
            log::warn!(
                "[{}] fixtures calendar failed ({}): {error}",
                crate::log_redaction::ALIAS_SPORTS_SOURCE_1,
                error.class()
            );
            Vec::new()
        }
    };
    // Empty results are cached too so a 404 calendar does not retry every refresh.
    store_ondays(def.key, season, now_epoch, dates.clone());
    dates
}

async fn league_ondays(
    transport: &dyn SportsTransport,
    def: &'static LeagueDef,
    now_epoch: i64,
) -> Option<Vec<i64>> {
    let today = time::floor_day(now_epoch);
    let season = time::season_year(now_epoch);
    let current = fetch_ondays(transport, def, season, now_epoch).await;
    if current.iter().any(|d| *d >= today) {
        return Some(current);
    }
    // Some competitions (e.g. AFC Asian Cup 2027) have no calendar entry in
    // the current European season year; try the next season before giving up.
    let next = fetch_ondays(transport, def, season + 1, now_epoch).await;
    if next.iter().any(|d| *d >= today) {
        return Some(next);
    }
    if !current.is_empty() {
        Some(current)
    } else if !next.is_empty() {
        Some(next)
    } else {
        None
    }
}

struct FetchTask {
    def: &'static LeagueDef,
    url: String,
}

pub(crate) async fn fetch(
    transport: &dyn SportsTransport,
    now_epoch: i64,
) -> Result<Vec<ProviderMatch>, SportsError> {
    let today = time::floor_day(now_epoch);
    let calendar_semaphore = Arc::new(tokio::sync::Semaphore::new(MAX_CONCURRENCY));
    let mut calendar_futures: Vec<
        Pin<Box<dyn Future<Output = (&'static LeagueDef, Option<Vec<i64>>)> + Send + '_>>,
    > = Vec::new();
    for def in league::LEAGUES {
        let semaphore = Arc::clone(&calendar_semaphore);
        calendar_futures.push(Box::pin(async move {
            let Ok(_permit) = semaphore.acquire().await else {
                return (def, None);
            };
            let dates = league_ondays(transport, def, now_epoch).await;
            (def, dates)
        }));
    }
    let calendars = join_all(calendar_futures).await;

    let mut tasks = Vec::new();
    for (def, ondays) in calendars {
        let targets = ondays
            .as_deref()
            .map(|dates| select_target_dates(dates, today, WINDOW_DAYS))
            .unwrap_or_default();
        if targets.is_empty() {
            tasks.push(FetchTask {
                def,
                url: default_scoreboard_url(def),
            });
            if LOOKBACK_DAYS > 0 {
                tasks.push(FetchTask {
                    def,
                    url: daily_scoreboard_url(def, today - LOOKBACK_DAYS * time::SECONDS_PER_DAY),
                });
            }
        } else {
            for day in targets {
                tasks.push(FetchTask {
                    def,
                    url: daily_scoreboard_url(def, day),
                });
            }
        }
    }

    let fetch_semaphore = Arc::new(tokio::sync::Semaphore::new(MAX_CONCURRENCY));
    let mut fetch_futures: Vec<
        Pin<
            Box<dyn Future<Output = (FetchTask, Result<HttpResponse, TransportError>)> + Send + '_>,
        >,
    > = Vec::new();
    for task in tasks {
        let semaphore = Arc::clone(&fetch_semaphore);
        fetch_futures.push(Box::pin(async move {
            let Ok(_permit) = semaphore.acquire().await else {
                let error = TransportError::new(TransportErrorKind::Other, "semaphore closed");
                return (task, Err(error));
            };
            let req = HttpRequest::get(task.url.clone()).header("Accept", "application/json");
            let result = client::send_with_retry(transport, &req, RetryPolicy::PRODUCTION).await;
            (task, result)
        }));
    }
    let responses = join_all(fetch_futures).await;

    let mut matches = Vec::new();
    let mut ok_count = 0usize;
    let mut first_error: Option<String> = None;
    for (task, result) in responses {
        match result {
            Ok(response) if response.is_success() => {
                match serde_json::from_slice::<Value>(&response.body) {
                    Ok(root) => {
                        ok_count += 1;
                        matches.extend(parse_scoreboard_value(&root, task.def));
                    }
                    Err(_error) => {
                        let detail = "fixtures returned invalid json (decode-parse)".to_string();
                        log::warn!(
                            "[{}] {detail}",
                            crate::log_redaction::ALIAS_SPORTS_SOURCE_1
                        );
                        if first_error.is_none() {
                            first_error = Some(detail);
                        }
                    }
                }
            }
            Ok(response) => {
                let detail = format!("fixtures HTTP {} (http-status)", response.status);
                log::warn!(
                    "[{}] {detail}",
                    crate::log_redaction::ALIAS_SPORTS_SOURCE_1
                );
                if first_error.is_none() {
                    first_error = Some(detail);
                }
            }
            Err(error) => {
                let detail = format!(
                    "fixtures request failed ({}): {error}",
                    error.class()
                );
                log::warn!(
                    "[{}] {detail}",
                    crate::log_redaction::ALIAS_SPORTS_SOURCE_1
                );
                if first_error.is_none() {
                    first_error = Some(detail);
                }
            }
        }
    }
    if ok_count == 0 {
        return Err(SportsError::new(
            ErrorCode::ProviderFailed,
            "espn",
            first_error.unwrap_or_else(|| "no scoreboard could be fetched".to_string()),
        ));
    }
    Ok(matches)
}

pub(crate) fn extract_ondays_dates(body: &[u8]) -> Vec<i64> {
    let Ok(root) = serde_json::from_slice::<Value>(body) else {
        return Vec::new();
    };
    let Some(items) = root
        .get("eventDate")
        .and_then(|d| d.get("dates"))
        .and_then(Value::as_array)
    else {
        return Vec::new();
    };
    let mut dates: Vec<i64> = items
        .iter()
        .filter_map(Value::as_str)
        .filter_map(time::parse_iso_utc)
        .map(time::floor_day)
        .collect();
    dates.sort_unstable();
    dates.dedup();
    dates
}

/// Picks calendar dates to fetch: every match date inside
/// `[today - LOOKBACK_DAYS, today + window_days]` plus the next upcoming
/// matchday block (first date + the following 3 days when present) when it is
/// further out (up to `NEXT_MATCHDAY_HORIZON_DAYS`).
pub(crate) fn select_target_dates(ondays: &[i64], today_epoch: i64, window_days: i64) -> Vec<i64> {
    let today = time::floor_day(today_epoch);
    let lookback_start = today - LOOKBACK_DAYS * time::SECONDS_PER_DAY;
    let window_end = today + window_days.max(0) * time::SECONDS_PER_DAY;
    let mut days: Vec<i64> = ondays.iter().map(|d| time::floor_day(*d)).collect();
    days.sort_unstable();
    days.dedup();
    let mut picked: Vec<i64> = days
        .iter()
        .copied()
        .filter(|day| *day >= lookback_start && *day <= window_end)
        .collect();
    let horizon = today + NEXT_MATCHDAY_HORIZON_DAYS * time::SECONDS_PER_DAY;
    if let Some(next) = days.iter().copied().find(|day| *day >= today) {
        if next > window_end && next <= horizon {
            // A matchday can span consecutive days (e.g. UCL Tue+Wed, cup
            // rounds Tue+Wed, international windows Thu-Sun); include the
            // block starting at the next matchday.
            let block_end = next + 3 * time::SECONDS_PER_DAY;
            for day in &days {
                if *day >= next && *day <= block_end && *day <= horizon {
                    picked.push(*day);
                }
            }
        }
    }
    picked.sort_unstable();
    picked.dedup();
    picked.truncate(MAX_TARGET_DATES);
    picked
}

#[cfg(test)]
pub(crate) fn parse_scoreboard(body: &[u8], league: &'static LeagueDef) -> Vec<ProviderMatch> {
    match serde_json::from_slice::<Value>(body) {
        Ok(root) => parse_scoreboard_value(&root, league),
        Err(_) => Vec::new(),
    }
}

fn parse_scoreboard_value(root: &Value, league: &'static LeagueDef) -> Vec<ProviderMatch> {
    let Some(events) = root.get("events").and_then(Value::as_array) else {
        return Vec::new();
    };
    events
        .iter()
        .filter_map(|event| parse_event(event, league))
        .collect()
}

fn parse_score(value: Option<&Value>) -> Option<u32> {
    let value = value?;
    value
        .as_u64()
        .map(|n| n as u32)
        .or_else(|| value.as_str().and_then(|s| s.trim().parse::<u32>().ok()))
        .or_else(|| value.as_f64().map(|n| n as u32))
}

fn team_text(team: &Value, key: &str) -> Option<String> {
    team.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

fn team_logo(team: &Value) -> Option<String> {
    let url = team_text(team, "logo")?;
    if url.starts_with("https://") {
        Some(url)
    } else {
        None
    }
}

/// ESPN exposes team logos under `/teamlogos/countries/` for national teams
/// and `/teamlogos/soccer/` for clubs. Unknown paths stay unclassified.
fn classify_team_kind(logo: Option<&str>) -> Option<String> {
    let logo = logo?;
    if logo.contains("/teamlogos/countries/") {
        Some("national".to_string())
    } else if logo.contains("/teamlogos/soccer/") {
        Some("club".to_string())
    } else {
        None
    }
}

fn parse_event(event: &Value, league: &'static LeagueDef) -> Option<ProviderMatch> {
    let kickoff_epoch = event
        .get("date")
        .and_then(Value::as_str)
        .and_then(time::parse_iso_utc)?;
    let comp = event
        .get("competitions")
        .and_then(Value::as_array)
        .and_then(|items| items.first())?;
    let status = comp.get("status").or_else(|| event.get("status"))?;
    let status_type = status.get("type")?;
    let type_name = status_type
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("");
    let state = status_type
        .get("state")
        .and_then(Value::as_str)
        .unwrap_or("");
    let description = status_type
        .get("description")
        .and_then(Value::as_str)
        .unwrap_or("");
    let detail = status_type
        .get("detail")
        .and_then(Value::as_str)
        .unwrap_or("");
    let upper_name = type_name.to_ascii_uppercase();
    if upper_name.contains("CANCEL")
        || upper_name.contains("POSTPON")
        || upper_name.contains("ABANDON")
    {
        return None;
    }

    let competitors = comp.get("competitors").and_then(Value::as_array)?;
    let mut home: Option<String> = None;
    let mut away: Option<String> = None;
    let mut home_id: Option<String> = None;
    let mut away_id: Option<String> = None;
    let mut home_abbr: Option<String> = None;
    let mut away_abbr: Option<String> = None;
    let mut home_logo: Option<String> = None;
    let mut away_logo: Option<String> = None;
    let mut home_kind: Option<String> = None;
    let mut away_kind: Option<String> = None;
    let mut score_home: Option<u32> = None;
    let mut score_away: Option<u32> = None;
    let mut penalty_home: Option<u32> = None;
    let mut penalty_away: Option<u32> = None;
    for competitor in competitors {
        let side = competitor
            .get("homeAway")
            .and_then(Value::as_str)
            .unwrap_or("");
        let Some(team) = competitor.get("team") else {
            continue;
        };
        let Some(name) = team
            .get("displayName")
            .and_then(Value::as_str)
            .or_else(|| team.get("name").and_then(Value::as_str))
            .or_else(|| team.get("shortDisplayName").and_then(Value::as_str))
        else {
            continue;
        };
        let competitor_id = team_text(team, "id").or_else(|| team_text(competitor, "id"));
        let team_abbr = team_text(team, "abbreviation");
        let logo = team_logo(team);
        let kind = classify_team_kind(logo.as_deref());
        let score = parse_score(competitor.get("score"));
        let shootout = parse_score(competitor.get("shootoutScore"));
        match side {
            "home" => {
                home = Some(name.to_string());
                home_id = competitor_id;
                home_abbr = team_abbr;
                home_logo = logo;
                home_kind = kind;
                score_home = score;
                penalty_home = shootout;
            }
            "away" => {
                away = Some(name.to_string());
                away_id = competitor_id;
                away_abbr = team_abbr;
                away_logo = logo;
                away_kind = kind;
                score_away = score;
                penalty_away = shootout;
            }
            _ => {}
        }
    }
    let home = home?;
    let away = away?;

    let leg_label = comp
        .get("leg")
        .and_then(|leg| leg.get("displayValue"))
        .and_then(Value::as_str)
        .map(str::to_string);
    let series_competitors = comp
        .get("series")
        .and_then(|series| series.get("competitors"))
        .and_then(Value::as_array);
    let aggregate_for = |team_id: &Option<String>| -> Option<u32> {
        let team_id = team_id.as_deref()?;
        series_competitors?.iter().find_map(|entry| {
            let id = entry.get("id").and_then(Value::as_str)?;
            if id == team_id {
                parse_score(entry.get("aggregateScore"))
            } else {
                None
            }
        })
    };
    let aggregate_home = aggregate_for(&home_id);
    let aggregate_away = aggregate_for(&away_id);

    let display_clock = status
        .get("displayClock")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty() && *value != "0'");
    let period_value = status
        .get("period")
        .and_then(Value::as_u64)
        .filter(|period| *period > 0)
        .map(|period| period as u32);

    let upper_detail = detail.to_ascii_uppercase();
    let (status_text, clock, period, phase): (String, Option<String>, Option<u32>, Option<String>) =
        match state {
            "pre" => ("upcoming".to_string(), None, None, None),
            "post" => {
                let phase = if upper_name.contains("PEN") || upper_detail.contains("PENS") {
                    Some("penalties".to_string())
                } else if upper_name.contains("AET")
                    || upper_name.contains("EXTRA_TIME")
                    || upper_detail == "AET"
                {
                    Some("extra_time".to_string())
                } else {
                    None
                };
                ("finished".to_string(), None, None, phase)
            }
            "in" => {
                let lower_desc = description.to_ascii_lowercase();
                let lower_detail = detail.to_ascii_lowercase();
                let is_halftime = upper_name.contains("HALFTIME")
                    || lower_desc.contains("halftime")
                    || lower_detail == "ht"
                    || lower_detail == "halftime";
                if is_halftime {
                    let clock = display_clock
                        .map(str::to_string)
                        .or_else(|| Some("45'".to_string()));
                    (
                        "halftime".to_string(),
                        clock,
                        period_value.or(Some(1)),
                        Some("halftime".to_string()),
                    )
                } else if upper_name.contains("PENALT")
                    || upper_name.contains("SHOOTOUT")
                    || period_value == Some(5)
                {
                    (
                        "live".to_string(),
                        None,
                        period_value.or(Some(5)),
                        Some("penalties".to_string()),
                    )
                } else if upper_name.contains("EXTRA_TIME")
                    || matches!(period_value, Some(3) | Some(4))
                {
                    (
                        "live".to_string(),
                        display_clock.map(str::to_string),
                        period_value,
                        Some("extra_time".to_string()),
                    )
                } else {
                    (
                        "live".to_string(),
                        display_clock.map(str::to_string),
                        period_value,
                        None,
                    )
                }
            }
            _ => return None,
        };

    let (score_home, score_away) = if status_text == "upcoming" {
        (None, None)
    } else {
        (score_home, score_away)
    };
    let (penalty_home, penalty_away) = if status_text == "upcoming" {
        (None, None)
    } else {
        (penalty_home, penalty_away)
    };

    let headline = comp
        .get("headlines")
        .and_then(Value::as_array)
        .and_then(|items| items.first())
        .and_then(|item| {
            item.get("shortLinkText")
                .and_then(Value::as_str)
                .or_else(|| item.get("description").and_then(Value::as_str))
        })
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_string);

    Some(ProviderMatch {
        source: SOURCE_ESPN,
        league_key: league.key,
        home,
        away,
        home_team_id: home_id,
        home_team_abbr: home_abbr,
        home_team_logo: home_logo,
        home_team_kind: home_kind,
        away_team_id: away_id,
        away_team_abbr: away_abbr,
        away_team_logo: away_logo,
        away_team_kind: away_kind,
        kickoff_epoch,
        status: status_text,
        clock,
        period,
        score_home,
        score_away,
        penalty_home,
        penalty_away,
        phase,
        aggregate_home,
        aggregate_away,
        leg_label,
        footybite_url: None,
        headline,
    })
}

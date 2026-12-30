//! Livescore public API provider (independent fallback fixtures + status).
//!
//! One request per UTC day returns every stage/event of that day:
//! `https://prod-public-api.livescore.com/v1/api/app/date/soccer/YYYYMMDD/0?MD=1`.
//! Stages are mapped onto the tracked registry by `(Snm, Cnm, CompN)` and
//! unknown leagues/stages are dropped.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use futures_util::future::join_all;
use serde_json::Value;

use crate::sports::client::{
    self, HttpRequest, HttpResponse, RetryPolicy, SportsTransport, TransportError,
    TransportErrorKind,
};
use crate::sports::error::{ErrorCode, SportsError};
use crate::sports::league::{self, LeagueDef};
use crate::sports::time;
use crate::sports::types::{ProviderMatch, SOURCE_LIVESCORE};

const BASE_URL: &str = "https://prod-public-api.livescore.com/v1/api/app/date/soccer";
const WINDOW_DAYS: i64 = 7;
/// Previous UTC day is fetched so late-yesterday matches stay in the list.
const LOOKBACK_DAYS: i64 = 1;
const MAX_CONCURRENCY: usize = 4;

pub(crate) async fn fetch(
    transport: &dyn SportsTransport,
    now_epoch: i64,
) -> Result<Vec<ProviderMatch>, SportsError> {
    let today = time::floor_day(now_epoch);
    let days: Vec<i64> = (-LOOKBACK_DAYS..=WINDOW_DAYS)
        .map(|offset| today + offset * time::SECONDS_PER_DAY)
        .collect();
    let semaphore = Arc::new(tokio::sync::Semaphore::new(MAX_CONCURRENCY));
    let mut futures: Vec<
        Pin<Box<dyn Future<Output = (String, Result<HttpResponse, TransportError>)> + Send + '_>>,
    > = Vec::new();
    for day in days {
        let url = format!("{BASE_URL}/{}/0?MD=1", time::format_compact_date(day));
        let semaphore = Arc::clone(&semaphore);
        futures.push(Box::pin(async move {
            let Ok(_permit) = semaphore.acquire().await else {
                let error = TransportError::new(TransportErrorKind::Other, "semaphore closed");
                return (url, Err(error));
            };
            let req = HttpRequest::get(url.clone()).header("Accept", "application/json");
            let result = client::send_with_retry(transport, &req, RetryPolicy::PRODUCTION).await;
            (url, result)
        }));
    }
    let responses = join_all(futures).await;

    let mut matches = Vec::new();
    let mut ok_count = 0usize;
    let mut first_error: Option<String> = None;
    for (_url, result) in responses {
        match result {
            Ok(response) if response.is_success() => {
                match serde_json::from_slice::<Value>(&response.body) {
                    Ok(root) => {
                        ok_count += 1;
                        matches.extend(parse_day_value(&root));
                    }
                    Err(_error) => {
                        let detail = "fixtures returned invalid json (decode-parse)".to_string();
                        log::warn!(
                            "[{}] {detail}",
                            crate::log_redaction::ALIAS_SPORTS_SOURCE_3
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
                    crate::log_redaction::ALIAS_SPORTS_SOURCE_3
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
                    crate::log_redaction::ALIAS_SPORTS_SOURCE_3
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
            "livescore",
            first_error.unwrap_or_else(|| "no day could be fetched".to_string()),
        ));
    }
    Ok(matches)
}

#[cfg(test)]
pub(crate) fn parse_day(body: &[u8]) -> Vec<ProviderMatch> {
    match serde_json::from_slice::<Value>(body) {
        Ok(root) => parse_day_value(&root),
        Err(_) => Vec::new(),
    }
}

fn parse_day_value(root: &Value) -> Vec<ProviderMatch> {
    let Some(stages) = root.get("Stages").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for stage in stages {
        let Some(league_def) = stage_league(stage) else {
            continue;
        };
        let Some(events) = stage.get("Events").and_then(Value::as_array) else {
            continue;
        };
        for event in events {
            if let Some(item) = parse_event(event, league_def) {
                out.push(item);
            }
        }
    }
    out
}

fn stage_league(stage: &Value) -> Option<&'static LeagueDef> {
    let snm = stage.get("Snm").and_then(Value::as_str).unwrap_or("");
    let cnm = stage.get("Cnm").and_then(Value::as_str).unwrap_or("");
    let comp = stage.get("CompN").and_then(Value::as_str);
    league::match_livescore(snm, cnm, comp)
}

/// Livescore `Img` values are relative paths (`enet/8667.png`,
/// `teambadge/liverpool-2024.png`) served from this team-image base.
const TEAM_IMAGE_BASE: &str = "https://storage.livescore.com/images/team/medium/";

struct LivescoreTeam {
    name: String,
    id: Option<String>,
    abbr: Option<String>,
    logo: Option<String>,
}

fn team_text_field(first: &Value, key: &str) -> Option<String> {
    let raw = first.get(key)?;
    let text = match raw {
        Value::String(value) => value.trim().to_string(),
        Value::Number(value) => value.to_string(),
        _ => return None,
    };
    if text.is_empty() {
        None
    } else {
        Some(text)
    }
}

fn livescore_team_logo(img: Option<&Value>) -> Option<String> {
    let raw = img?.as_str()?.trim();
    if raw.is_empty() || raw.starts_with('/') || raw.contains("..") || raw.contains("://") {
        return None;
    }
    Some(format!("{TEAM_IMAGE_BASE}{raw}"))
}

fn team_info(value: Option<&Value>) -> Option<LivescoreTeam> {
    let value = value?;
    let first = if let Some(items) = value.as_array() {
        items.first()?
    } else {
        value
    };
    let name = first
        .get("Nm")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|name| !name.is_empty())?
        .to_string();
    Some(LivescoreTeam {
        name,
        id: team_text_field(first, "ID"),
        abbr: team_text_field(first, "Abr"),
        logo: livescore_team_logo(first.get("Img")),
    })
}

fn parse_score(value: Option<&Value>) -> Option<u32> {
    let value = value?;
    value
        .as_u64()
        .map(|n| n as u32)
        .or_else(|| value.as_str().and_then(|s| s.trim().parse::<u32>().ok()))
        .or_else(|| value.as_f64().map(|n| n as u32))
}

fn clock_from_eps(eps: &str) -> Option<String> {
    let trimmed = eps.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("NS") {
        return None;
    }
    let digits_only = trimmed.chars().all(|ch| ch.is_ascii_digit() || ch == '+');
    if !digits_only || !trimmed.chars().any(|ch| ch.is_ascii_digit()) {
        return None;
    }
    Some(format!("{trimmed}'"))
}

fn parse_event(event: &Value, league_def: &'static LeagueDef) -> Option<ProviderMatch> {
    let esd = event.get("Esd").and_then(|value| {
        value
            .as_str()
            .map(str::to_string)
            .or_else(|| value.as_u64().map(|n| n.to_string()))
    });
    let kickoff_epoch = esd.as_deref().and_then(time::parse_esd_utc)?;
    let home_team = team_info(event.get("T1"))?;
    let away_team = team_info(event.get("T2"))?;
    let eps = event
        .get("Eps")
        .and_then(Value::as_str)
        .unwrap_or("NS")
        .trim()
        .to_ascii_uppercase();
    if matches!(
        eps.as_str(),
        "ABANDONED" | "CANCELLED" | "CANC" | "PST" | "POSTPONED"
    ) {
        return None;
    }
    let (status, clock, period) = match eps.as_str() {
        "NS" => ("upcoming".to_string(), None, None),
        "HT" => ("halftime".to_string(), Some("45'".to_string()), Some(1)),
        "FT" | "AET" | "AP" | "PEN" | "FT_PEN" => ("finished".to_string(), None, None),
        "1H" => ("live".to_string(), None, Some(1)),
        "2H" => ("live".to_string(), None, Some(2)),
        "ET" => ("live".to_string(), None, Some(3)),
        other => {
            let clock = clock_from_eps(other);
            let period = clock
                .as_deref()
                .and_then(|c| c.trim_end_matches('\'').split('+').next())
                .and_then(|mins| mins.parse::<u32>().ok())
                .map(|mins| if mins > 45 { 2 } else { 1 });
            ("live".to_string(), clock, period)
        }
    };
    let (score_home, score_away) = if status == "upcoming" {
        (None, None)
    } else {
        (parse_score(event.get("Tr1")), parse_score(event.get("Tr2")))
    };
    Some(ProviderMatch {
        source: SOURCE_LIVESCORE,
        league_key: league_def.key,
        home: home_team.name,
        away: away_team.name,
        home_team_id: home_team.id,
        home_team_abbr: home_team.abbr,
        home_team_logo: home_team.logo,
        home_team_kind: None,
        away_team_id: away_team.id,
        away_team_abbr: away_team.abbr,
        away_team_logo: away_team.logo,
        away_team_kind: None,
        kickoff_epoch,
        status,
        clock,
        period,
        score_home,
        score_away,
        penalty_home: None,
        penalty_away: None,
        phase: None,
        aggregate_home: None,
        aggregate_away: None,
        leg_label: None,
        footybite_url: None,
        headline: None,
    })
}

//! Serde DTOs for the sports commands. Field names serialize as camelCase.

use serde::{Deserialize, Serialize};

pub(crate) const SOURCE_ESPN: &str = "espn";
pub(crate) const SOURCE_FOOTYBITE: &str = "footybite";
pub(crate) const SOURCE_LIVESCORE: &str = "livescore";
pub(crate) const LANGUAGE_VI: &str = "vi";
pub(crate) const LANGUAGE_EN: &str = "en";

/// Metadata trust order: ESPN is authoritative for live status/clock/score,
/// Livescore is the secondary, footybite only supplies fixtures + match URLs.
pub(crate) fn source_rank(source: &str) -> u8 {
    match source {
        SOURCE_ESPN => 0,
        SOURCE_LIVESCORE => 1,
        SOURCE_FOOTYBITE => 2,
        _ => 3,
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SportsMatch {
    /// Stable 16-hex id derived from league + canonical kickoff + normalized teams.
    pub id: String,
    pub league_key: String,
    pub league_name: String,
    /// flag-icons country code (e.g. `gb-eng`, `it`, `de`, `es`, `fr`) or null.
    pub country_code: Option<String>,
    /// Competition icon key for non-domestic competitions (e.g. `ucl`, `uel`).
    pub competition_key: Option<String>,
    /// `league` | `cup` | `super_cup` | `ucl` | `uel` | `uecl` |
    /// `club_world_cup` | `intercontinental_cup` | `national_team` |
    /// `qualifier` | `friendly`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub competition_type: Option<String>,
    pub home_team: String,
    pub away_team: String,
    /// Provider team identity for per-team badges/flags (optional for old
    /// cached snapshots and providers that do not expose it).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub home_team_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub home_team_abbr: Option<String>,
    #[serde(skip_serializing)]
    pub home_team_logo: Option<String>,
    /// Opaque token for the local protocol image route (never a source URL).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub home_team_logo_id: Option<String>,
    /// `club` | `national` (only when the provider data makes it unambiguous).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub home_team_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub away_team_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub away_team_abbr: Option<String>,
    #[serde(skip_serializing)]
    pub away_team_logo: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub away_team_logo_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub away_team_kind: Option<String>,
    pub title: String,
    /// ISO-8601 UTC, e.g. `2026-12-29T19:30:00Z`.
    pub kickoff_utc: String,
    /// `upcoming` | `live` | `halftime` | `finished`.
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clock: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub period: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub score_home: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub score_away: Option<u32>,
    /// Penalty shootout tally from ESPN `competitors[].shootoutScore`
    /// (null when there was no shootout).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub penalty_home: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub penalty_away: Option<u32>,
    /// Source-derived match phase: `halftime` | `extra_time` | `penalties`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub phase: Option<String>,
    /// Aggregate score from ESPN `competitions[0].series.competitors[].aggregateScore`
    /// (only when the source provides it; never computed locally).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub aggregate_home: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub aggregate_away: Option<u32>,
    /// ESPN `competitions[0].leg.displayValue`, e.g. `1st Leg` / `2nd Leg`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub leg_label: Option<String>,
    #[serde(skip_serializing)]
    pub footybite_url: Option<String>,
    /// Source headline when a provider supplies one (ESPN recap/preview only);
    /// never fabricated and not an official "big match" tag.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub headline: Option<String>,
    pub sources: Vec<String>,
    /// Real end time when a source provides it (currently always null).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ended_at_utc: Option<String>,
    /// For `finished` matches only: kickoff + 125 minutes (estimated final
    /// whistle incl. halftime and stoppage; extra time not modelled). FE
    /// should persist its own observed finish time to hide after 30 minutes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub estimated_ended_at_utc: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceFailure {
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SportsListResult {
    pub matches: Vec<SportsMatch>,
    pub sources_ok: Vec<String>,
    pub sources_failed: Vec<SourceFailure>,
}

/// One playable source/broadcaster candidate for a match, with its own health.
/// `link_url` is internal (used by the probe / future resolver) and is never
/// serialized: the frontend persists only source metadata, not stream URLs or
/// tokens.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SportsStreamSource {
    pub id: String,
    pub name: String,
    pub provider: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quality_hint: Option<String>,
    /// `green` | `orange` | `red` | null (null sorts after red).
    pub health: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub health_reason: Option<String>,
    /// `vi` | `en` | null (unknown). Serialized as-is so the frontend can
    /// badge and sort VN commentary before other green sources.
    pub language: Option<String>,
    #[serde(skip)]
    pub(crate) link_url: Option<String>,
    /// Internal re-resolution plan; registered into `source_registry` before
    /// the source is returned to the frontend, then cleared.
    #[serde(skip)]
    pub(crate) plan: Option<crate::source_registry::SportsSourcePlan>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SportsMatchSources {
    pub match_id: String,
    /// `available` (at least one source found, regardless of health) |
    /// `pre_live` (no links open yet) | `unavailable` (no stream page).
    pub state: String,
    pub sources: Vec<SportsStreamSource>,
    pub checked_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SportsHealth {
    /// `green` | `orange` | `red`.
    pub state: String,
    pub reason: String,
    pub checked_at: String,
}

/// Provider-normalised match before merge/id assignment.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ProviderMatch {
    pub source: &'static str,
    pub league_key: &'static str,
    pub home: String,
    pub away: String,
    pub home_team_id: Option<String>,
    pub home_team_abbr: Option<String>,
    pub home_team_logo: Option<String>,
    pub home_team_kind: Option<String>,
    pub away_team_id: Option<String>,
    pub away_team_abbr: Option<String>,
    pub away_team_logo: Option<String>,
    pub away_team_kind: Option<String>,
    pub kickoff_epoch: i64,
    pub status: String,
    pub clock: Option<String>,
    pub period: Option<u32>,
    pub score_home: Option<u32>,
    pub score_away: Option<u32>,
    pub penalty_home: Option<u32>,
    pub penalty_away: Option<u32>,
    pub phase: Option<String>,
    pub aggregate_home: Option<u32>,
    pub aggregate_away: Option<u32>,
    pub leg_label: Option<String>,
    pub footybite_url: Option<String>,
    pub headline: Option<String>,
}

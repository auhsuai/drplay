//! Cross-provider match merge, dedupe and stable id generation.
//!
//! Algorithm:
//! 1. Normalize team names (diacritics folded, `&` -> `and`, generic club
//!    tokens stripped, common aliases unified) and drop matches whose kickoff
//!    is older than `PAST_WINDOW_SECS` (30h, covering the full previous UTC
//!    day plus late finishes after UTC midnight).
//! 2. Sort deterministically, then cluster matches from any providers that
//!    share the same `leagueKey`, have kickoffs within ±10 minutes, and have
//!    similar home AND away team names (alias equality, token-subset, or
//!    token Jaccard >= 0.5).
//! 3. Within a cluster the highest-trust source wins (ESPN > Livescore >
//!    footybite) for id, teams, kickoff, status, clock, period and score.
//!    Missing fields are filled from the next source in rank order; the
//!    footybite URL and source headline are taken from whichever source has
//!    them. `sources` lists every contributing provider in rank order.
//! 4. `id` is the first 16 hex chars of
//!    `sha256("{leagueKey}|{kickoffUtc}|{normHome}|{normAway}")` computed from
//!    the canonical (highest-rank) match, so it is independent of provider
//!    arrival order. Limitation: if a match first appears only via a
//!    secondary provider and later ESPN arrives with a different normalized
//!    name/kickoff, the id can change once; alias normalization + the ±10 min
//!    tolerance keep this rare.

use std::collections::HashSet;

use sha2::{Digest, Sha256};

use crate::sports::league;
use crate::sports::time;
use crate::sports::types::{source_rank, ProviderMatch, SportsMatch};

/// Keep up to 30 hours of past kickoffs: a full previous UTC matchday
/// (00:00-23:59) plus match duration and refresh delay.
pub(crate) const PAST_WINDOW_SECS: i64 = 30 * 60 * 60;
const MERGE_KICKOFF_TOLERANCE_SECS: i64 = 10 * 60;
const ESTIMATED_MATCH_DURATION_SECS: i64 = 125 * 60;
const ID_HEX_CHARS: usize = 16;
/// Suffixes that distinguish reserve/youth sides from the senior team.
const RESERVE_OR_YOUTH_MARKERS: [&str; 5] = ["ii", "b", "u21", "u23", "reserves"];
/// Minimum length of an exact token that can anchor a truncated-prefix match.
const MIN_PREFIX_ANCHOR_CHARS: usize = 4;

fn has_distinguishing_suffix_mismatch(a_tokens: &[&str], b_tokens: &[&str]) -> bool {
    RESERVE_OR_YOUTH_MARKERS
        .iter()
        .any(|marker| a_tokens.contains(marker) != b_tokens.contains(marker))
}

fn tokens_match_with_truncated_prefix(a_tokens: &[&str], b_tokens: &[&str]) -> bool {
    if a_tokens.len() != b_tokens.len() || a_tokens.is_empty() {
        return false;
    }
    let mut has_anchor = false;
    for (a, b) in a_tokens.iter().zip(b_tokens) {
        if a == b {
            if a.len() >= MIN_PREFIX_ANCHOR_CHARS {
                has_anchor = true;
            }
        } else if !a.starts_with(b) && !b.starts_with(a) {
            return false;
        }
    }
    has_anchor
}

fn fold_char(ch: char) -> Option<char> {
    let folded = match ch {
        'à' | 'á' | 'â' | 'ã' | 'ä' | 'å' | 'ā' | 'ă' | 'ą' => 'a',
        'ç' | 'ć' | 'č' => 'c',
        'ď' | 'đ' => 'd',
        'è' | 'é' | 'ê' | 'ë' | 'ē' | 'ė' | 'ę' => 'e',
        'ğ' => 'g',
        'ì' | 'í' | 'î' | 'ï' | 'ī' | 'į' => 'i',
        'ł' => 'l',
        'ñ' | 'ń' | 'ň' => 'n',
        'ò' | 'ó' | 'ô' | 'õ' | 'ö' | 'ø' | 'ō' | 'ő' => 'o',
        'ř' => 'r',
        'ś' | 'š' | 'ş' => 's',
        'ť' => 't',
        'ù' | 'ú' | 'û' | 'ü' | 'ū' | 'ů' | 'ű' => 'u',
        'ý' | 'ÿ' => 'y',
        'ź' | 'ż' | 'ž' => 'z',
        _ => return None,
    };
    Some(folded)
}

fn strip_token(token: &str) -> bool {
    matches!(
        token,
        "fc" | "afc"
            | "cf"
            | "sc"
            | "ac"
            | "as"
            | "ss"
            | "ssc"
            | "rc"
            | "rcd"
            | "ud"
            | "cd"
            | "ca"
            | "sv"
            | "vfb"
            | "tsg"
            | "fsv"
            | "sk"
            | "fk"
            | "bk"
            | "club"
            | "football"
            | "calcio"
            | "the"
    )
}

pub(crate) fn normalize_team_name(raw: &str) -> String {
    let mut text = String::with_capacity(raw.len());
    for ch in raw.chars() {
        let lower = ch.to_lowercase().next().unwrap_or(ch);
        if lower == '&' {
            text.push_str(" and ");
            continue;
        }
        if lower == 'ß' {
            text.push_str("ss");
            continue;
        }
        if lower.is_ascii_alphanumeric() {
            text.push(lower);
        } else if let Some(folded) = fold_char(lower) {
            text.push(folded);
        } else if lower.is_alphanumeric() && !lower.is_ascii() {
            // Unknown non-ASCII letters are dropped to keep tokens comparable.
            text.push(' ');
        } else {
            text.push(' ');
        }
    }
    let normalized = text
        .split_whitespace()
        .filter(|token| !strip_token(token))
        .collect::<Vec<_>>()
        .join(" ");
    match normalized.as_str() {
        "man utd" | "man united" | "manchester utd" => "manchester united".to_string(),
        "man city" => "manchester city".to_string(),
        "spurs" | "tottenham" => "tottenham hotspur".to_string(),
        "wolves" | "wolverhampton" => "wolverhampton wanderers".to_string(),
        "brighton" => "brighton and hove albion".to_string(),
        "newcastle" => "newcastle united".to_string(),
        "nottm forest" | "notts forest" => "nottingham forest".to_string(),
        "sheffield wed" | "sheff wed" => "sheffield wednesday".to_string(),
        "sheffield utd" | "sheff utd" => "sheffield united".to_string(),
        "west ham" => "west ham united".to_string(),
        "west brom" => "west bromwich albion".to_string(),
        "psg" | "paris sg" => "paris saint germain".to_string(),
        "bayern" | "bayern munchen" | "bayern munich" => "bayern munich".to_string(),
        "dortmund" | "bvb" => "borussia dortmund".to_string(),
        "leverkusen" => "bayer leverkusen".to_string(),
        "inter" | "inter milan" | "internazionale" => "internazionale".to_string(),
        "barca" => "barcelona".to_string(),
        "atletico" | "atletico madrid" | "atleti" => "atletico madrid".to_string(),
        "juve" => "juventus".to_string(),
        "gladbach" => "borussia monchengladbach".to_string(),
        "koln" | "cologne" => "koln".to_string(),
        other => other.to_string(),
    }
}

pub(crate) fn teams_similar(a: &str, b: &str) -> bool {
    if a == b {
        return !a.is_empty();
    }
    let a_tokens: Vec<&str> = a.split(' ').filter(|t| !t.is_empty()).collect();
    let b_tokens: Vec<&str> = b.split(' ').filter(|t| !t.is_empty()).collect();
    if a_tokens.is_empty() || b_tokens.is_empty() {
        return false;
    }
    if has_distinguishing_suffix_mismatch(&a_tokens, &b_tokens) {
        return false;
    }
    let (short, long) = if a_tokens.len() <= b_tokens.len() {
        (&a_tokens, &b_tokens)
    } else {
        (&b_tokens, &a_tokens)
    };
    if short.iter().all(|token| long.contains(token)) && short.iter().any(|token| token.len() >= 4)
    {
        return true;
    }
    let intersection = a_tokens
        .iter()
        .filter(|token| b_tokens.contains(token))
        .count();
    let union = a_tokens.len() + b_tokens.len() - intersection;
    if intersection > 0 && intersection * 2 >= union {
        return true;
    }
    tokens_match_with_truncated_prefix(&a_tokens, &b_tokens)
}

pub(crate) fn compute_match_id(
    league_key: &str,
    kickoff_utc: &str,
    home_norm: &str,
    away_norm: &str,
) -> String {
    let mut hasher = Sha256::new();
    hasher.update(format!("{league_key}|{kickoff_utc}|{home_norm}|{away_norm}").as_bytes());
    let digest = hasher.finalize();
    let mut out = String::with_capacity(ID_HEX_CHARS);
    for byte in digest.iter().take(ID_HEX_CHARS / 2) {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

struct Entry {
    item: ProviderMatch,
    rank: u8,
    home_norm: String,
    away_norm: String,
}

impl Entry {
    fn new(item: ProviderMatch) -> Self {
        let home_norm = normalize_team_name(&item.home);
        let away_norm = normalize_team_name(&item.away);
        let rank = source_rank(item.source);
        Self {
            item,
            rank,
            home_norm,
            away_norm,
        }
    }

    fn matches(&self, other: &Entry) -> bool {
        self.item.league_key == other.item.league_key
            && (self.item.kickoff_epoch - other.item.kickoff_epoch).abs()
                <= MERGE_KICKOFF_TOLERANCE_SECS
            && teams_similar(&self.home_norm, &other.home_norm)
            && teams_similar(&self.away_norm, &other.away_norm)
    }
}

fn first_team_field<F>(members: &[&Entry], pick: F) -> Option<String>
where
    F: Fn(&ProviderMatch) -> Option<&String>,
{
    members.iter().find_map(|entry| pick(&entry.item).cloned())
}

pub(crate) fn merge_matches(items: Vec<ProviderMatch>, now_epoch: i64) -> Vec<SportsMatch> {
    let mut entries: Vec<Entry> = items
        .into_iter()
        .filter(|item| item.kickoff_epoch >= now_epoch - PAST_WINDOW_SECS)
        .map(Entry::new)
        .collect();
    entries.sort_by(|a, b| {
        a.item
            .league_key
            .cmp(b.item.league_key)
            .then(a.item.kickoff_epoch.cmp(&b.item.kickoff_epoch))
            .then(a.rank.cmp(&b.rank))
            .then(a.item.source.cmp(b.item.source))
            .then(a.home_norm.cmp(&b.home_norm))
            .then(a.away_norm.cmp(&b.away_norm))
            .then(a.item.home.cmp(&b.item.home))
            .then(a.item.away.cmp(&b.item.away))
    });

    let mut clusters: Vec<Vec<usize>> = Vec::new();
    for idx in 0..entries.len() {
        let mut placed = false;
        for cluster in clusters.iter_mut() {
            if cluster
                .iter()
                .any(|member| entries[*member].matches(&entries[idx]))
            {
                cluster.push(idx);
                placed = true;
                break;
            }
        }
        if !placed {
            clusters.push(vec![idx]);
        }
    }

    let mut built: Vec<(i64, SportsMatch)> = Vec::new();
    for mut cluster in clusters {
        cluster.sort_by(|left, right| {
            let a = &entries[*left];
            let b = &entries[*right];
            a.rank
                .cmp(&b.rank)
                .then(a.item.source.cmp(b.item.source))
                .then(a.item.kickoff_epoch.cmp(&b.item.kickoff_epoch))
                .then(a.item.home.cmp(&b.item.home))
                .then(a.item.away.cmp(&b.item.away))
        });
        let members: Vec<&Entry> = cluster.iter().map(|idx| &entries[*idx]).collect();
        let canonical = members[0];
        let Some(def) = league::find_by_key(canonical.item.league_key) else {
            continue;
        };

        let kickoff_epoch = canonical.item.kickoff_epoch;
        let kickoff_utc = time::format_iso_utc(kickoff_epoch);
        let id = compute_match_id(
            def.key,
            &kickoff_utc,
            &canonical.home_norm,
            &canonical.away_norm,
        );
        let status = canonical.item.status.clone();
        // Clock/period describe the canonical status only: a finished ESPN
        // match must not inherit a stale halftime clock from Livescore.
        let clock = if status == "live" || status == "halftime" {
            canonical.item.clock.clone().or_else(|| {
                members
                    .iter()
                    .filter(|entry| entry.item.status == status)
                    .find_map(|entry| entry.item.clock.clone())
            })
        } else {
            None
        };
        let period = if status == "live" || status == "halftime" {
            canonical.item.period.or_else(|| {
                members
                    .iter()
                    .filter(|entry| entry.item.status == status)
                    .find_map(|entry| entry.item.period)
            })
        } else {
            None
        };
        let scores = members
            .iter()
            .find(|entry| entry.item.score_home.is_some() || entry.item.score_away.is_some())
            .map(|entry| (entry.item.score_home, entry.item.score_away))
            .unwrap_or((None, None));
        let penalties = members
            .iter()
            .find(|entry| entry.item.penalty_home.is_some() || entry.item.penalty_away.is_some())
            .map(|entry| (entry.item.penalty_home, entry.item.penalty_away))
            .unwrap_or((None, None));
        let phase = canonical.item.phase.clone();
        let aggregate = members
            .iter()
            .find(|entry| {
                entry.item.aggregate_home.is_some() || entry.item.aggregate_away.is_some()
            })
            .map(|entry| (entry.item.aggregate_home, entry.item.aggregate_away))
            .unwrap_or((None, None));
        let leg_label = members
            .iter()
            .find_map(|entry| entry.item.leg_label.clone());
        let footybite_url = members
            .iter()
            .find_map(|entry| entry.item.footybite_url.clone());
        let headline = members.iter().find_map(|entry| entry.item.headline.clone());
        let mut seen_sources = HashSet::new();
        let mut sources = Vec::new();
        for entry in &members {
            if seen_sources.insert(entry.item.source) {
                sources.push(entry.item.source.to_string());
            }
        }
        let estimated_ended_at_utc = if status == "finished" {
            Some(time::format_iso_utc(
                kickoff_epoch + ESTIMATED_MATCH_DURATION_SECS,
            ))
        } else {
            None
        };
        let home = canonical.item.home.clone();
        let away = canonical.item.away.clone();
        let home_team_id = first_team_field(&members, |m| m.home_team_id.as_ref());
        let home_team_abbr = first_team_field(&members, |m| m.home_team_abbr.as_ref());
        let home_team_logo = first_team_field(&members, |m| m.home_team_logo.as_ref());
        let home_team_kind = first_team_field(&members, |m| m.home_team_kind.as_ref());
        let away_team_id = first_team_field(&members, |m| m.away_team_id.as_ref());
        let away_team_abbr = first_team_field(&members, |m| m.away_team_abbr.as_ref());
        let away_team_logo = first_team_field(&members, |m| m.away_team_logo.as_ref());
        let away_team_kind = first_team_field(&members, |m| m.away_team_kind.as_ref());
        let title = format!("{home} vs {away}");
        let built_match = SportsMatch {
            id,
            league_key: def.key.to_string(),
            league_name: def.name.to_string(),
            country_code: def.country_code.map(str::to_string),
            competition_key: def.competition_key.map(str::to_string),
            competition_type: Some(def.competition_type.as_str().to_string()),
            home_team: home,
            away_team: away,
            home_team_id,
            home_team_abbr,
            home_team_logo,
            home_team_logo_id: None,
            home_team_kind,
            away_team_id,
            away_team_abbr,
            away_team_logo,
            away_team_logo_id: None,
            away_team_kind,
            title,
            kickoff_utc,
            status,
            clock,
            period,
            score_home: scores.0,
            score_away: scores.1,
            penalty_home: penalties.0,
            penalty_away: penalties.1,
            phase,
            aggregate_home: aggregate.0,
            aggregate_away: aggregate.1,
            leg_label,
            footybite_url,
            headline,
            sources,
            ended_at_utc: None,
            estimated_ended_at_utc,
        };
        built.push((kickoff_epoch, built_match));
    }
    built.sort_by(|a, b| {
        a.0.cmp(&b.0)
            .then(a.1.league_key.cmp(&b.1.league_key))
            .then(a.1.title.cmp(&b.1.title))
    });
    built.into_iter().map(|(_, item)| item).collect()
}

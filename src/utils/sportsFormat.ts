/** Upcoming > 12h => full local date/time; <= 12h => HH:MM:SS countdown. */
export const SPORTS_COUNTDOWN_LONG_MS = 12 * 60 * 60_000;
/** Upcoming <= 60m => metadata highlighted in the brand blue token. */
export const SPORTS_COUNTDOWN_SOON_MS = 60 * 60_000;
/** Pre-live LED window: from 60m before kickoff the LED is red (not open yet). */
export const SPORTS_PRELIVE_WINDOW_MS = 60 * 60_000;

export interface SportsTimeDisplay {
  kind: "date" | "countdown" | "waiting" | "kickoff" | "finished";
  text: string;
  soon: boolean;
  remainingMs?: number | undefined;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/** Local `dd/MM/yyyy · HH:mm`. */
export function formatSportsLocalDateTime(ms: number): string {
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return "";
  return `${pad2(date.getDate())}/${pad2(date.getMonth() + 1)}/${String(date.getFullYear())} · ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

/** Local `HH:mm`. */
export function formatSportsLocalTime(ms: number): string {
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return "";
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

/** Estimated live delay in whole seconds; null when there is no estimate
 *  (no PDT in the manifest), clamped at 0 for negative clock-skew values. */
export function sportsLatencySeconds(
  latencyMs: number | null | undefined,
): number | null {
  if (typeof latencyMs !== "number" || !Number.isFinite(latencyMs)) return null;
  return Math.max(0, Math.round(latencyMs / 1000));
}

/** `HH:MM:SS` (clamped at zero, rounded up so it never shows 00:00:00 early). */
export function formatSportsCountdown(remainingMs: number): string {
  const totalSec = Math.max(0, Math.ceil(remainingMs / 1000));
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  return `${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)}`;
}

/**
 * Time column content for a match row:
 * - upcoming > 12h: local `dd/MM/yyyy · HH:mm`
 * - upcoming <= 12h: countdown `HH:MM:SS` (soon flag within 60m)
 * - upcoming at/after kickoff: waiting (never a negative countdown)
 * - finished: `FT` (finished state instead of a start time)
 * - live/halftime: local kickoff `HH:mm`
 */
export function getSportsTimeDisplay(
  row: { status: string; kickoff: number },
  nowMs: number,
): SportsTimeDisplay {
  if (row.status === "upcoming") {
    if (!Number.isFinite(row.kickoff) || row.kickoff <= 0) {
      return { kind: "date", text: "", soon: false };
    }
    const remaining = row.kickoff - nowMs;
    if (remaining > SPORTS_COUNTDOWN_LONG_MS) {
      return {
        kind: "date",
        text: formatSportsLocalDateTime(row.kickoff),
        soon: false,
      };
    }
    if (remaining > 0) {
      return {
        kind: "countdown",
        text: formatSportsCountdown(remaining),
        soon: remaining <= SPORTS_COUNTDOWN_SOON_MS,
        remainingMs: remaining,
      };
    }
    return { kind: "waiting", text: "", soon: true };
  }
  if (row.status === "finished") {
    return { kind: "finished", text: "FT", soon: false };
  }
  return {
    kind: "kickoff",
    text: Number.isFinite(row.kickoff)
      ? formatSportsLocalTime(row.kickoff)
      : "",
    soon: false,
  };
}

export interface SportsScoreInput {
  status: string;
  scoreHome?: number | undefined;
  scoreAway?: number | undefined;
  penaltyHome?: number | undefined;
  penaltyAway?: number | undefined;
  phase?: string | undefined;
  clock?: string | null | undefined;
  /** Accepted for shape compatibility; intentionally never formatted. */
  aggregateHome?: number | undefined;
  aggregateAway?: number | undefined;
  legLabel?: string | undefined;
}

export interface SportsScoreDisplay {
  hasScore: boolean;
  home: string;
  away: string;
  /** Full-time / half-time tag; live matches show `clock` instead. */
  stageLabel: "HT" | "FT" | null;
  clock: string | null;
}

function scoreText(
  score: number,
  penalty: number | undefined,
  shootout: boolean,
): string {
  if (shootout && typeof penalty === "number" && Number.isFinite(penalty)) {
    return `${String(score)}(${String(penalty)})`;
  }
  return String(score);
}

/**
 * Score display next to the team names. Upcoming matches never show 0-0.
 * Penalty shootout tallies render in parentheses right after the main score
 * (`1(5) - 1(4)`). Extra-time / aggregate / leg fields are intentionally not
 * formatted here (not approved for display yet).
 */
export function getSportsScoreDisplay(
  match: SportsScoreInput,
): SportsScoreDisplay {
  const empty: SportsScoreDisplay = {
    hasScore: false,
    home: "",
    away: "",
    stageLabel: null,
    clock: null,
  };
  if (match.status === "upcoming") return empty;
  const home = match.scoreHome;
  const away = match.scoreAway;
  if (
    typeof home !== "number" ||
    typeof away !== "number" ||
    !Number.isFinite(home) ||
    !Number.isFinite(away)
  ) {
    return empty;
  }
  const shootout = match.phase === "penalties";
  const stageLabel =
    match.status === "halftime"
      ? "HT"
      : match.status === "finished"
        ? "FT"
        : null;
  const clockText = match.clock?.trim() ?? "";
  return {
    hasScore: true,
    home: scoreText(home, match.penaltyHome, shootout),
    away: scoreText(away, match.penaltyAway, shootout),
    stageLabel,
    clock: match.status === "live" && clockText !== "" ? clockText : null,
  };
}

export type SportsStatusLabelKey =
  | "sports.status.halftime"
  | "sports.status.penalties"
  | "sports.status.waiting";

/**
 * i18n key for the extra metadata status text (null = nothing to show).
 * Finished matches return null: the `FT` badge and time column already
 * convey the finished state.
 */
export function getSportsStatusLabelKey(
  match: { status: string; phase?: string | undefined; kickoff: number },
  nowMs: number,
): SportsStatusLabelKey | null {
  if (match.status === "halftime") return "sports.status.halftime";
  if (match.status === "live" && match.phase === "penalties") {
    return "sports.status.penalties";
  }
  if (match.status === "upcoming" && nowMs >= match.kickoff) {
    return "sports.status.waiting";
  }
  return null;
}

export type SportsLedState = "green" | "orange" | "red";

export const SPORTS_LED_CLASS: Record<SportsLedState, string> = {
  green: "bg-emerald-500",
  orange: "bg-amber-500",
  red: "bg-red-500",
};

export const SPORTS_LED_LABEL_KEY: Record<
  SportsLedState,
  "sports.led.green" | "sports.led.orange" | "sports.led.red"
> = {
  green: "sports.led.green",
  orange: "sports.led.orange",
  red: "sports.led.red",
};

/**
 * Per-row LED state:
 * - finished: no LED,
 * - live/halftime: probed health, defaulting to red (not watchable yet),
 * - upcoming within 60m before kickoff (or past kickoff while still upcoming):
 *   red because sources are not open yet,
 * - other upcoming: no LED.
 */
export function resolveSportsLed(
  row: { status: string; kickoff: number; health?: string | undefined },
  nowMs: number,
): SportsLedState | null {
  if (row.status === "finished") return null;
  if (row.status === "live" || row.status === "halftime") {
    return row.health === "green" ||
      row.health === "orange" ||
      row.health === "red"
      ? row.health
      : "red";
  }
  if (row.status === "upcoming") {
    if (!Number.isFinite(row.kickoff) || row.kickoff <= 0) return null;
    return nowMs >= row.kickoff - SPORTS_PRELIVE_WINDOW_MS ? "red" : null;
  }
  return null;
}

export type SportsCompetitionIconKey =
  | "ucl"
  | "uel"
  | "uecl"
  | "club_world_cup"
  | "intercontinental_cup"
  | "super_cup"
  | "national_team"
  | "qualifier"
  | "friendly"
  | "cup";

const TYPE_ICON_KEYS: Record<string, SportsCompetitionIconKey> = {
  ucl: "ucl",
  uel: "uel",
  uecl: "uecl",
  club_world_cup: "club_world_cup",
  super_cup: "super_cup",
  intercontinental_cup: "intercontinental_cup",
  national_team: "national_team",
  qualifier: "qualifier",
  friendly: "friendly",
  cup: "cup",
};

function iconKeyFromCompetitionKey(key: string): SportsCompetitionIconKey {
  if (key === "ucl") return "ucl";
  if (key === "uel") return "uel";
  if (key === "uecl") return "uecl";
  if (key === "fifa_cwc" || key === "club_world_cup") return "club_world_cup";
  if (key === "fifa_intercontinental" || key === "intercontinental_cup") {
    return "intercontinental_cup";
  }
  if (key === "uefa_super_cup" || key === "super_cup") return "super_cup";
  if (key.includes("qual")) return "qualifier";
  if (key === "international_friendlies" || key === "friendly") {
    return "friendly";
  }
  if (
    key === "world_cup" ||
    key === "euro" ||
    key === "nations_league" ||
    key === "copa_america" ||
    key === "afcon" ||
    key === "asian_cup" ||
    key === "national_team"
  ) {
    return "national_team";
  }
  return "cup";
}

/**
 * Domestic competitions carry a `countryCode` and render a flag (null here).
 * Everything else renders a competition icon derived from competitionType,
 * then competitionKey.
 */
export function competitionIconKey(match: {
  countryCode?: string | undefined;
  competitionKey?: string | undefined;
  competitionType?: string | undefined;
}): SportsCompetitionIconKey | null {
  if (
    typeof match.countryCode === "string" &&
    match.countryCode.trim() !== ""
  ) {
    return null;
  }
  const type = match.competitionType?.trim() ?? "";
  if (type !== "" && type in TYPE_ICON_KEYS) {
    return TYPE_ICON_KEYS[type] ?? "cup";
  }
  const key = match.competitionKey?.trim() ?? "";
  if (key !== "") return iconKeyFromCompetitionKey(key);
  return "cup";
}

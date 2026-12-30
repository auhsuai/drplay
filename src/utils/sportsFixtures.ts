import type { SportsFixtureRow } from "../db/types";
import type { SportsMatch } from "./sportsApi";

/** Finished matches stay visible for this long after their finish time. */
export const SPORTS_FINISHED_HIDE_MS = 30 * 60_000;
/** Fallback match length (kickoff + 125m) when no source gives an end time. */
export const SPORTS_ESTIMATED_FINISH_MS = 125 * 60_000;
/** Active poll window: kickoff - 60m .. kickoff + 150m. */
export const SPORTS_ACTIVE_WINDOW_BEFORE_MS = 60 * 60_000;
export const SPORTS_ACTIVE_WINDOW_AFTER_MS = 150 * 60_000;
export const SPORTS_ACTIVE_REFRESH_MS = 60_000;
export const SPORTS_IDLE_REFRESH_MS = 10 * 60_000;
/** Health probes are throttled per match to at most once per minute. */
export const SPORTS_HEALTH_PROBE_INTERVAL_MS = 60_000;
/**
 * Cached upcoming rows absent from the incoming list are deleted once kickoff
 * is older than this grace (covers a full previous UTC day + provider delay)
 * so a stale row cannot stick on "Waiting to start" forever. They are never
 * synthesized as finished.
 */
export const SPORTS_STALE_UPCOMING_GRACE_MS = 24 * 60 * 60_000;

export function parseSportsIsoMs(
  value: string | null | undefined,
): number | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed === "") return null;
  const parsed = Date.parse(trimmed);
  return Number.isNaN(parsed) ? null : parsed;
}

function normalizeHealthState(
  value: SportsFixtureRow["health"],
): "green" | "orange" | "red" | undefined {
  return value === "green" || value === "orange" || value === "red"
    ? value
    : undefined;
}

/** Resolve the effective finish timestamp for a finished row. */
export function sportsRowFinishedAt(row: {
  status: string;
  finishedAt?: number | undefined;
  estimatedEndedAtUtc?: string | undefined;
  kickoff: number;
  kickoffUtc?: string | undefined;
}): number | null {
  if (row.status !== "finished") return null;
  if (typeof row.finishedAt === "number" && Number.isFinite(row.finishedAt)) {
    return row.finishedAt;
  }
  const estimated = parseSportsIsoMs(row.estimatedEndedAtUtc);
  if (estimated !== null) return estimated;
  const kickoff =
    Number.isFinite(row.kickoff) && row.kickoff > 0
      ? row.kickoff
      : parseSportsIsoMs(row.kickoffUtc);
  if (kickoff === null) return null;
  return kickoff + SPORTS_ESTIMATED_FINISH_MS;
}

export function isSportsFinishedExpired(
  row: Pick<
    SportsFixtureRow,
    "status" | "finishedAt" | "estimatedEndedAtUtc" | "kickoff" | "kickoffUtc"
  >,
  nowMs: number,
): boolean {
  if (row.status !== "finished") return false;
  const finishedAt = sportsRowFinishedAt(row);
  if (finishedAt === null) return false;
  return nowMs >= finishedAt + SPORTS_FINISHED_HIDE_MS;
}

export function isSportsMatchVisible(
  row: Pick<
    SportsFixtureRow,
    "status" | "finishedAt" | "estimatedEndedAtUtc" | "kickoff" | "kickoffUtc"
  >,
  nowMs: number,
): boolean {
  return !isSportsFinishedExpired(row, nowMs);
}

/** Listing-side visibility filter against the current wall clock. */
export function visibleSportsFixturesNow(
  rows: readonly SportsFixtureRow[],
): SportsFixtureRow[] {
  const now = Date.now();
  return rows.filter((row) => isSportsMatchVisible(row, now));
}

export function isSportsUpcomingStale(
  row: Pick<SportsFixtureRow, "status" | "kickoff">,
  nowMs: number,
): boolean {
  if (row.status !== "upcoming") return false;
  if (!Number.isFinite(row.kickoff) || row.kickoff <= 0) return false;
  return nowMs > row.kickoff + SPORTS_STALE_UPCOMING_GRACE_MS;
}

/**
 * True when a cached upcoming row is already beyond the active window
 * (kickoff + 150m) and must be reconciled against providers instead of
 * trusting the cache TTL.
 */
export function hasOverdueUpcomingSportsMatch(
  rows: readonly Pick<SportsFixtureRow, "status" | "kickoff">[],
  nowMs: number,
): boolean {
  return rows.some(
    (row) =>
      row.status === "upcoming" &&
      Number.isFinite(row.kickoff) &&
      row.kickoff > 0 &&
      nowMs > row.kickoff + SPORTS_ACTIVE_WINDOW_AFTER_MS,
  );
}

export function isSportsMatchActive(
  row: Pick<SportsFixtureRow, "status" | "kickoff">,
  nowMs: number,
): boolean {
  if (row.status === "live" || row.status === "halftime") return true;
  return (
    nowMs >= row.kickoff - SPORTS_ACTIVE_WINDOW_BEFORE_MS &&
    nowMs <= row.kickoff + SPORTS_ACTIVE_WINDOW_AFTER_MS
  );
}

export function hasActiveSportsMatch(
  rows: readonly Pick<SportsFixtureRow, "status" | "kickoff">[],
  nowMs: number,
): boolean {
  return rows.some((row) => isSportsMatchActive(row, nowMs));
}

/**
 * Delay until the next scheduled refresh cycle. Active window => 60s; idle
 * cache => 10 minutes, but wake at the next T-60m window boundary if sooner
 * so an upcoming match switches to the active cadence on time.
 */
export function nextSportsRefreshDelayMs(
  rows: readonly Pick<SportsFixtureRow, "status" | "kickoff">[],
  nowMs: number,
): number {
  if (hasActiveSportsMatch(rows, nowMs)) return SPORTS_ACTIVE_REFRESH_MS;
  let earliestWake: number | null = null;
  for (const row of rows) {
    if (row.status !== "upcoming") continue;
    const wakeAt = row.kickoff - SPORTS_ACTIVE_WINDOW_BEFORE_MS;
    if (wakeAt <= nowMs) return SPORTS_ACTIVE_REFRESH_MS;
    if (earliestWake === null || wakeAt < earliestWake) earliestWake = wakeAt;
  }
  if (earliestWake === null) return SPORTS_IDLE_REFRESH_MS;
  return Math.min(SPORTS_IDLE_REFRESH_MS, earliestWake - nowMs);
}

export interface SportsMergeResult {
  /** Final rows to persist (incoming merged rows + unexpired cached rows). */
  rows: SportsFixtureRow[];
  /** Keys of expired cached rows to delete. */
  deleteKeys: [string, string][];
  /** Incoming matches whose cached status changed into halftime. */
  halftimeTransitions: SportsMatch[];
}

function buildFixtureRow(
  accountId: string,
  match: SportsMatch,
  existing: SportsFixtureRow | undefined,
  now: number,
): SportsFixtureRow {
  const kickoff = parseSportsIsoMs(match.kickoffUtc) ?? 0;
  let finishedAt: number | undefined;
  if (match.status === "finished") {
    if (
      existing?.status === "finished" &&
      typeof existing.finishedAt === "number" &&
      Number.isFinite(existing.finishedAt)
    ) {
      finishedAt = existing.finishedAt;
    } else if (existing !== undefined && existing.status !== "finished") {
      finishedAt = now;
    } else {
      finishedAt =
        parseSportsIsoMs(match.estimatedEndedAtUtc) ??
        (kickoff > 0 ? kickoff + SPORTS_ESTIMATED_FINISH_MS : now);
    }
  }
  const health = normalizeHealthState(existing?.health);
  // Team identity (badge/flag) fields: incoming values fill old cached rows;
  // when a later refresh omits them, the already-known cached value is kept.
  const homeTeamId = match.homeTeamId ?? existing?.homeTeamId;
  const homeTeamAbbr = match.homeTeamAbbr ?? existing?.homeTeamAbbr;
  const homeTeamLogo = match.homeTeamLogo ?? existing?.homeTeamLogo;
  const homeTeamKind = match.homeTeamKind ?? existing?.homeTeamKind;
  const awayTeamId = match.awayTeamId ?? existing?.awayTeamId;
  const awayTeamAbbr = match.awayTeamAbbr ?? existing?.awayTeamAbbr;
  const awayTeamLogo = match.awayTeamLogo ?? existing?.awayTeamLogo;
  const awayTeamKind = match.awayTeamKind ?? existing?.awayTeamKind;
  return {
    accountId,
    id: match.id,
    kickoff,
    leagueKey: match.leagueKey,
    leagueName: match.leagueName,
    ...(match.countryCode !== undefined
      ? { countryCode: match.countryCode }
      : {}),
    ...(match.competitionKey !== undefined
      ? { competitionKey: match.competitionKey }
      : {}),
    ...(match.competitionType !== undefined
      ? { competitionType: match.competitionType }
      : {}),
    homeTeam: match.homeTeam,
    awayTeam: match.awayTeam,
    ...(homeTeamId !== undefined ? { homeTeamId } : {}),
    ...(homeTeamAbbr !== undefined ? { homeTeamAbbr } : {}),
    ...(homeTeamLogo !== undefined ? { homeTeamLogo } : {}),
    ...(homeTeamKind !== undefined ? { homeTeamKind } : {}),
    ...(awayTeamId !== undefined ? { awayTeamId } : {}),
    ...(awayTeamAbbr !== undefined ? { awayTeamAbbr } : {}),
    ...(awayTeamLogo !== undefined ? { awayTeamLogo } : {}),
    ...(awayTeamKind !== undefined ? { awayTeamKind } : {}),
    title: match.title,
    kickoffUtc: match.kickoffUtc,
    status: match.status,
    ...(match.clock !== undefined ? { clock: match.clock } : {}),
    ...(match.period !== undefined ? { period: match.period } : {}),
    ...(match.scoreHome !== undefined ? { scoreHome: match.scoreHome } : {}),
    ...(match.scoreAway !== undefined ? { scoreAway: match.scoreAway } : {}),
    ...(match.penaltyHome !== undefined
      ? { penaltyHome: match.penaltyHome }
      : {}),
    ...(match.penaltyAway !== undefined
      ? { penaltyAway: match.penaltyAway }
      : {}),
    ...(match.phase !== undefined ? { phase: match.phase } : {}),
    ...(match.aggregateHome !== undefined
      ? { aggregateHome: match.aggregateHome }
      : {}),
    ...(match.aggregateAway !== undefined
      ? { aggregateAway: match.aggregateAway }
      : {}),
    ...(match.legLabel !== undefined ? { legLabel: match.legLabel } : {}),
    ...(match.footybiteUrl !== undefined
      ? { footybiteUrl: match.footybiteUrl }
      : {}),
    ...(match.headline !== undefined ? { headline: match.headline } : {}),
    sources: [...match.sources],
    ...(match.endedAtUtc !== undefined
      ? { endedAtUtc: match.endedAtUtc }
      : {}),
    ...(match.estimatedEndedAtUtc !== undefined
      ? { estimatedEndedAtUtc: match.estimatedEndedAtUtc }
      : {}),
    ...(finishedAt !== undefined ? { finishedAt } : {}),
    ...(existing?.health !== undefined && health !== undefined
      ? { health }
      : {}),
    ...(existing?.healthReason !== undefined
      ? { healthReason: existing.healthReason }
      : {}),
    ...(existing?.healthCheckedAt !== undefined
      ? { healthCheckedAt: existing.healthCheckedAt }
      : {}),
    updatedAt: now,
  };
}

/**
 * Merge a fetched sports list into the cached fixture rows:
 * - incoming rows keep probed health fields from the cached row,
 * - finishedAt is recorded on transition, kept when already finished, and
 *   falls back to estimatedEndedAtUtc / kickoff+125m when first seen,
 * - finished rows older than 30 minutes are dropped and deleted,
 * - cached rows absent from the incoming list stay unless expired or an
 *   upcoming row is past the stale grace (deleted, never marked finished), and
 * - status changes into halftime are reported for one-shot notifications.
 */
export function mergeSportsFixtures(
  accountId: string,
  existing: readonly SportsFixtureRow[],
  incoming: readonly SportsMatch[],
  now: number,
): SportsMergeResult {
  const existingById = new Map<string, SportsFixtureRow>();
  for (const row of existing) {
    if (row.accountId !== accountId) continue;
    existingById.set(row.id, row);
  }
  const incomingById = new Map<string, SportsMatch>();
  for (const match of incoming) incomingById.set(match.id, match);

  const rows: SportsFixtureRow[] = [];
  const deleteKeys: [string, string][] = [];
  const halftimeTransitions: SportsMatch[] = [];
  const handled = new Set<string>();

  for (const match of incomingById.values()) {
    handled.add(match.id);
    const previous = existingById.get(match.id);
    const row = buildFixtureRow(accountId, match, previous, now);
    if (match.status === "halftime" && previous !== undefined) {
      if (previous.status !== "halftime") halftimeTransitions.push(match);
    }
    if (isSportsFinishedExpired(row, now)) {
      if (previous !== undefined) deleteKeys.push([accountId, match.id]);
      continue;
    }
    rows.push(row);
  }

  for (const row of existingById.values()) {
    if (handled.has(row.id)) continue;
    if (isSportsFinishedExpired(row, now) || isSportsUpcomingStale(row, now)) {
      deleteKeys.push([accountId, row.id]);
      continue;
    }
    rows.push(row);
  }

  return { rows, deleteKeys, halftimeTransitions };
}

import { invoke } from "@tauri-apps/api/core";
import { sanitizeString } from "./logRedaction";
import { captureError } from "./errorLog";
import { isHhpandaGateEnabled } from "./hhpandaGate";
import type {
  SportsLanguage,
  SportsMatchSources,
  SportsMatchSourcesState,
  SportsStreamSource,
} from "./sportsSources";

export type {
  SportsMatchSources,
  SportsMatchSourcesState,
  SportsStreamSource,
} from "./sportsSources";

export const SPORTS_LIST_MATCHES_COMMAND = "sports_list_matches";
export const SPORTS_PROBE_HEALTH_COMMAND = "sports_probe_health";
export const SPORTS_MATCH_SOURCES_COMMAND = "sports_match_sources";
export const SPORTS_LIST_TIMEOUT_MS = 65_000;
export const SPORTS_PROBE_TIMEOUT_MS = 45_000;
/** Server-side resolve + per-source probe can take several seconds. */
export const SPORTS_MATCH_SOURCES_TIMEOUT_MS = 25_000;

const LOG_SOURCE = "sportsApi";

export type SportsMatchStatus = "upcoming" | "live" | "halftime" | "finished";
export type SportsHealthState = "green" | "orange" | "red";
/** Provider team classification: national teams show flags, clubs show crests. */
export type SportsTeamKind = "club" | "national";

export interface SportsSourceFailure {
  source: string;
  code?: string | undefined;
  message: string;
}

export interface SportsListResult {
  matches: SportsMatch[];
  sourcesOk: string[];
  sourcesFailed: SportsSourceFailure[];
}

export interface SportsMatch {
  id: string;
  leagueKey: string;
  leagueName: string;
  countryCode?: string | undefined;
  competitionKey?: string | undefined;
  competitionType?: string | undefined;
  homeTeam: string;
  awayTeam: string;
  homeTeamId?: string | undefined;
  homeTeamAbbr?: string | undefined;
  homeTeamLogoId?: string | undefined;
  homeTeamKind?: SportsTeamKind | undefined;
  awayTeamId?: string | undefined;
  awayTeamAbbr?: string | undefined;
  awayTeamLogoId?: string | undefined;
  awayTeamKind?: SportsTeamKind | undefined;
  title: string;
  kickoffUtc: string;
  status: SportsMatchStatus;
  clock?: string | undefined;
  period?: number | undefined;
  scoreHome?: number | undefined;
  scoreAway?: number | undefined;
  penaltyHome?: number | undefined;
  penaltyAway?: number | undefined;
  phase?: string | undefined;
  aggregateHome?: number | undefined;
  aggregateAway?: number | undefined;
  legLabel?: string | undefined;
  headline?: string | undefined;
  sources: string[];
  endedAtUtc?: string | undefined;
  estimatedEndedAtUtc?: string | undefined;
}

export interface SportsHealth {
  state: SportsHealthState;
  reason: string;
  checkedAt: string;
}

export type SportsApiErrorKind =
  "gate_disabled" | "timeout" | "command" | "parse" | "unknown";

export class SportsApiError extends Error {
  readonly kind: SportsApiErrorKind;

  constructor(kind: SportsApiErrorKind, message: string) {
    super(message);
    this.name = "SportsApiError";
    this.kind = kind;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== ""
    ? value.trim()
    : undefined;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function optionalTeamKind(value: unknown): SportsTeamKind | undefined {
  return value === "club" || value === "national" ? value : undefined;
}

const SPORTS_LOGO_ID_PATTERN = /^sl_[A-Za-z0-9_-]{8,128}$/;

function optionalLogoId(value: unknown): string | undefined {
  const id = nonEmptyString(value);
  return id !== undefined && SPORTS_LOGO_ID_PATTERN.test(id) ? id : undefined;
}

function normalizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const entry of value) {
    const text = nonEmptyString(entry);
    if (text !== undefined && !out.includes(text)) out.push(text);
  }
  return out;
}

const STATUSES: readonly SportsMatchStatus[] = [
  "upcoming",
  "live",
  "halftime",
  "finished",
];

function isSportsMatchStatus(value: unknown): value is SportsMatchStatus {
  return (
    typeof value === "string" && (STATUSES as readonly string[]).includes(value)
  );
}

function normalizeMatch(raw: unknown): SportsMatch | null {
  if (!isRecord(raw)) return null;
  const id = nonEmptyString(raw.id);
  const leagueKey = nonEmptyString(raw.leagueKey);
  const leagueName = nonEmptyString(raw.leagueName);
  const homeTeam = nonEmptyString(raw.homeTeam);
  const awayTeam = nonEmptyString(raw.awayTeam);
  const title = nonEmptyString(raw.title);
  const kickoffUtc = nonEmptyString(raw.kickoffUtc);
  if (
    id === undefined ||
    leagueKey === undefined ||
    leagueName === undefined ||
    homeTeam === undefined ||
    awayTeam === undefined ||
    title === undefined ||
    kickoffUtc === undefined ||
    !isSportsMatchStatus(raw.status)
  ) {
    return null;
  }
  const countryCode = nonEmptyString(raw.countryCode);
  const competitionKey = nonEmptyString(raw.competitionKey);
  const competitionType = nonEmptyString(raw.competitionType);
  const clock = nonEmptyString(raw.clock);
  const period = optionalNumber(raw.period);
  const scoreHome = optionalNumber(raw.scoreHome);
  const scoreAway = optionalNumber(raw.scoreAway);
  const penaltyHome = optionalNumber(raw.penaltyHome);
  const penaltyAway = optionalNumber(raw.penaltyAway);
  const phase = nonEmptyString(raw.phase);
  const aggregateHome = optionalNumber(raw.aggregateHome);
  const aggregateAway = optionalNumber(raw.aggregateAway);
  const legLabel = nonEmptyString(raw.legLabel);
  const headline = nonEmptyString(raw.headline);
  const endedAtUtc = nonEmptyString(raw.endedAtUtc);
  const estimatedEndedAtUtc = nonEmptyString(raw.estimatedEndedAtUtc);
  const homeTeamId = nonEmptyString(raw.homeTeamId);
  const homeTeamAbbr = nonEmptyString(raw.homeTeamAbbr);
  const homeTeamLogoId = optionalLogoId(raw.homeTeamLogoId);
  const homeTeamKind = optionalTeamKind(raw.homeTeamKind);
  const awayTeamId = nonEmptyString(raw.awayTeamId);
  const awayTeamAbbr = nonEmptyString(raw.awayTeamAbbr);
  const awayTeamLogoId = optionalLogoId(raw.awayTeamLogoId);
  const awayTeamKind = optionalTeamKind(raw.awayTeamKind);
  return {
    id,
    leagueKey,
    leagueName,
    ...(countryCode !== undefined ? { countryCode } : {}),
    ...(competitionKey !== undefined ? { competitionKey } : {}),
    ...(competitionType !== undefined ? { competitionType } : {}),
    homeTeam,
    awayTeam,
    ...(homeTeamId !== undefined ? { homeTeamId } : {}),
    ...(homeTeamAbbr !== undefined ? { homeTeamAbbr } : {}),
    ...(homeTeamLogoId !== undefined ? { homeTeamLogoId } : {}),
    ...(homeTeamKind !== undefined ? { homeTeamKind } : {}),
    ...(awayTeamId !== undefined ? { awayTeamId } : {}),
    ...(awayTeamAbbr !== undefined ? { awayTeamAbbr } : {}),
    ...(awayTeamLogoId !== undefined ? { awayTeamLogoId } : {}),
    ...(awayTeamKind !== undefined ? { awayTeamKind } : {}),
    title,
    kickoffUtc,
    status: raw.status,
    ...(clock !== undefined ? { clock } : {}),
    ...(period !== undefined ? { period } : {}),
    ...(scoreHome !== undefined ? { scoreHome } : {}),
    ...(scoreAway !== undefined ? { scoreAway } : {}),
    ...(penaltyHome !== undefined ? { penaltyHome } : {}),
    ...(penaltyAway !== undefined ? { penaltyAway } : {}),
    ...(phase !== undefined ? { phase } : {}),
    ...(aggregateHome !== undefined ? { aggregateHome } : {}),
    ...(aggregateAway !== undefined ? { aggregateAway } : {}),
    ...(legLabel !== undefined ? { legLabel } : {}),
    ...(headline !== undefined ? { headline } : {}),
    sources: normalizeStringArray(raw.sources),
    ...(endedAtUtc !== undefined ? { endedAtUtc } : {}),
    ...(estimatedEndedAtUtc !== undefined ? { estimatedEndedAtUtc } : {}),
  };
}

function normalizeListResult(raw: unknown): SportsListResult | null {
  if (!isRecord(raw) || !Array.isArray(raw.matches)) return null;
  const seen = new Set<string>();
  const matches: SportsMatch[] = [];
  for (const entry of raw.matches) {
    const match = normalizeMatch(entry);
    if (match === null || seen.has(match.id)) continue;
    seen.add(match.id);
    matches.push(match);
  }
  const failures: SportsSourceFailure[] = [];
  if (Array.isArray(raw.sourcesFailed)) {
    for (const entry of raw.sourcesFailed) {
      if (!isRecord(entry)) continue;
      const source = nonEmptyString(entry.source);
      const message = sanitizeString(optionalString(entry.message) ?? "");
      if (source === undefined) continue;
      const code = nonEmptyString(entry.code);
      failures.push({
        source,
        message,
        ...(code !== undefined ? { code } : {}),
      });
    }
  }
  return {
    matches,
    sourcesOk: normalizeStringArray(raw.sourcesOk),
    sourcesFailed: failures,
  };
}

function normalizeHealth(raw: unknown): SportsHealth | null {
  if (!isRecord(raw)) return null;
  const state = raw.state;
  if (state !== "green" && state !== "orange" && state !== "red") return null;
  const reasonRaw = nonEmptyString(raw.reason);
  const checkedAt = nonEmptyString(raw.checkedAt);
  if (reasonRaw === undefined || checkedAt === undefined) return null;
  const reason = sanitizeString(reasonRaw);
  return { state, reason, checkedAt };
}

const SOURCES_STATES: readonly SportsMatchSourcesState[] = [
  "available",
  "pre_live",
  "unavailable",
];

function normalizeSourceHealth(value: unknown): SportsHealthState | null {
  return value === "green" || value === "orange" || value === "red"
    ? value
    : null;
}

function normalizeSourceLanguage(
  value: unknown,
): SportsLanguage | null | undefined {
  if (value === "vi" || value === "en") return value;
  if (value === null) return null;
  return undefined;
}

function normalizeStreamSource(raw: unknown): SportsStreamSource | null {
  if (!isRecord(raw)) return null;
  const id = nonEmptyString(raw.id);
  const name = nonEmptyString(raw.name);
  const provider = nonEmptyString(raw.provider);
  if (id === undefined || name === undefined || provider === undefined) {
    return null;
  }
  const qualityHint = nonEmptyString(raw.qualityHint);
  const healthReasonRaw = nonEmptyString(raw.healthReason);
  const healthReason =
    healthReasonRaw !== undefined ? sanitizeString(healthReasonRaw) : undefined;
  const language = normalizeSourceLanguage(raw.language);
  return {
    id,
    name,
    provider,
    ...(qualityHint !== undefined ? { qualityHint } : {}),
    health: normalizeSourceHealth(raw.health),
    ...(healthReason !== undefined ? { healthReason } : {}),
    ...(language !== undefined ? { language } : {}),
  };
}

function normalizeMatchSources(raw: unknown): SportsMatchSources | null {
  if (!isRecord(raw)) return null;
  const matchId = nonEmptyString(raw.matchId);
  const checkedAt = nonEmptyString(raw.checkedAt);
  if (
    matchId === undefined ||
    checkedAt === undefined ||
    typeof raw.state !== "string" ||
    !(SOURCES_STATES as readonly string[]).includes(raw.state) ||
    !Array.isArray(raw.sources)
  ) {
    return null;
  }
  const seen = new Set<string>();
  const sources: SportsStreamSource[] = [];
  for (const entry of raw.sources) {
    const source = normalizeStreamSource(entry);
    if (source === null || seen.has(source.id)) continue;
    seen.add(source.id);
    sources.push(source);
  }
  return {
    matchId,
    state: raw.state as SportsMatchSourcesState,
    sources,
    checkedAt,
  };
}

function classifyError(error: unknown): SportsApiErrorKind {
  if (error instanceof SportsApiError) return error.kind;
  if (error instanceof Error && error.name === "TimeoutError") return "timeout";
  if (typeof error === "string" || error instanceof Error) return "command";
  return "unknown";
}

async function invokeWithTimeout<T>(
  command: string,
  args: Record<string, unknown>,
  timeoutMs: number,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const timeoutError = new Error(`${command} timed out`);
        timeoutError.name = "TimeoutError";
        reject(timeoutError);
      }, timeoutMs);
    });
    return await Promise.race([invoke<T>(command, args), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function runCommand<T>(
  label: "list-matches" | "probe-health" | "match-sources",
  command: string,
  args: Record<string, unknown>,
  timeoutMs: number,
  normalize: (raw: unknown) => T | null,
): Promise<T> {
  if (!isHhpandaGateEnabled()) {
    throw new SportsApiError("gate_disabled", `${command} skipped: gate off`);
  }
  try {
    const raw = await invokeWithTimeout<unknown>(command, args, timeoutMs);
    const value = normalize(raw);
    if (value === null) {
      throw new SportsApiError("parse", `${command} returned malformed data`);
    }
    return value;
  } catch (error: unknown) {
    const kind = classifyError(error);
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: `sports-${label}-failed:${kind}`,
    });
    if (error instanceof SportsApiError && error.kind === kind) throw error;
    throw new SportsApiError(kind, `${command} failed (${kind})`);
  }
}

export function sportsListMatches(): Promise<SportsListResult> {
  return runCommand(
    "list-matches",
    SPORTS_LIST_MATCHES_COMMAND,
    {},
    SPORTS_LIST_TIMEOUT_MS,
    normalizeListResult,
  );
}

export function sportsProbeHealth(matchId: string): Promise<SportsHealth> {
  const trimmed = matchId.trim();
  if (trimmed === "") {
    return Promise.reject(
      new SportsApiError("parse", "sports_probe_health requires matchId"),
    );
  }
  return runCommand(
    "probe-health",
    SPORTS_PROBE_HEALTH_COMMAND,
    { matchId: trimmed },
    SPORTS_PROBE_TIMEOUT_MS,
    normalizeHealth,
  );
}

export function sportsMatchSources(
  matchId: string,
): Promise<SportsMatchSources> {
  const trimmed = matchId.trim();
  if (trimmed === "") {
    return Promise.reject(
      new SportsApiError("parse", "sports_match_sources requires matchId"),
    );
  }
  return runCommand(
    "match-sources",
    SPORTS_MATCH_SOURCES_COMMAND,
    { matchId: trimmed },
    SPORTS_MATCH_SOURCES_TIMEOUT_MS,
    normalizeMatchSources,
  );
}

import { drplayProtocolUrl } from "./drplayProtocol";
import { SPORTS_PRELIVE_WINDOW_MS, type SportsLedState } from "./sportsFormat";

const SPORTS_LOGO_ID_PATTERN = /^sl_[A-Za-z0-9_-]{8,128}$/;

/** Local protocol URL for an opaque team badge/flag token; undefined when absent. */
export function sportsLogoUrl(logoId: string | undefined): string | undefined {
  if (logoId === undefined || !SPORTS_LOGO_ID_PATTERN.test(logoId)) {
    return undefined;
  }
  return drplayProtocolUrl(`sports-logo?team=${encodeURIComponent(logoId)}`);
}

export type SportsLanguage = "vi" | "en";

export interface SportsStreamSource {
  id: string;
  name: string;
  provider: string;
  qualityHint?: string | undefined;
  health: SportsLedState | null;
  healthReason?: string | undefined;
  language?: SportsLanguage | null | undefined;
}

export type SportsMatchSourcesState = "available" | "pre_live" | "unavailable";

export interface SportsMatchSources {
  matchId: string;
  state: SportsMatchSourcesState;
  sources: SportsStreamSource[];
  checkedAt: string;
}

/** Auto-refresh cadence while a match detail stays open. */
export const SPORTS_MATCH_SOURCES_REFRESH_MS = 60_000;

function sourceRank(source: SportsStreamSource): number {
  if (source.health === "green") return source.language === "vi" ? 0 : 1;
  if (source.health === "orange") return 2;
  if (source.health === "red") return 3;
  return 4;
}

/** Same order as Rust: VN green < other green < orange < red < unknown, name A-Z, name, id. */
export function sortSportsSources(
  sources: readonly SportsStreamSource[],
): SportsStreamSource[] {
  return [...sources].sort((a, b) => {
    const rank = sourceRank(a) - sourceRank(b);
    if (rank !== 0) return rank;
    const lowerA = a.name.toLowerCase();
    const lowerB = b.name.toLowerCase();
    if (lowerA !== lowerB) return lowerA < lowerB ? -1 : 1;
    if (a.name !== b.name) return a.name < b.name ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

/** Unknown/null per-source health always renders as the red LED. */
export function resolveSportsSourceLed(
  health: SportsStreamSource["health"] | undefined,
): SportsLedState {
  return health === "green" || health === "orange" || health === "red"
    ? health
    : "red";
}

/**
 * `sports_match_sources` is only invoked for live/halftime matches and
 * upcoming matches inside the 60-minute pre-live window. Finished and far
 * upcoming matches never hit the network command.
 */
export function isSportsSourcesFetchable(
  row: { status: string; kickoff: number },
  nowMs: number,
): boolean {
  if (row.status === "live" || row.status === "halftime") return true;
  if (row.status !== "upcoming") return false;
  if (!Number.isFinite(row.kickoff) || row.kickoff <= 0) return false;
  return nowMs >= row.kickoff - SPORTS_PRELIVE_WINDOW_MS;
}

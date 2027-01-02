import {
  sortSportsSources,
  type SportsLanguage,
  type SportsStreamSource,
} from "./sportsSources";

/** A confirmed paused-for-cache stall lasting this long is a dead stream. */
export const SPORTS_BUFFER_STALL_MS = 8_000;
/** time-pos not advancing for this long is a dead stream. */
export const SPORTS_TIME_STALL_MS = 10_000;
/** Consecutive upstream segment failures reported by the relay. */
export const SPORTS_SEGMENT_FAILURE_THRESHOLD = 3;
/** Cadence for polling the relay's per-session health. */
export const SPORTS_SEGMENT_HEALTH_POLL_MS = 2_000;
/** Watchdog cadence for the time-pos stall check. */
export const SPORTS_RECOVERY_TICK_MS = 1_000;
/** Bounded backoff between recovery actions. */
export const SPORTS_RECOVERY_BACKOFF_BASE_MS = 1_000;
export const SPORTS_RECOVERY_BACKOFF_MAX_MS = 8_000;
/** Automatic source switches allowed per match inside the sliding window. */
export const SPORTS_AUTO_SWITCH_MAX = 3;
export const SPORTS_AUTO_SWITCH_WINDOW_MS = 5 * 60_000;
export const SPORTS_MANUAL_SWITCH_EVENT = "drplay:sports-manual-switch";

interface MatchRecoveryState {
  autoSwitches: number[];
  triedSourceNames: Set<string>;
  reResolvedSourceIds: Set<string>;
}

const recoveryStates = new Map<string, MatchRecoveryState>();

function stateFor(matchId: string): MatchRecoveryState {
  let state = recoveryStates.get(matchId);
  if (state === undefined) {
    state = {
      autoSwitches: [],
      triedSourceNames: new Set<string>(),
      reResolvedSourceIds: new Set<string>(),
    };
    recoveryStates.set(matchId, state);
  }
  return state;
}

export function __resetSportsRecoveryForTests(): void {
  recoveryStates.clear();
}

/** Manual/initial source play starts a fresh automatic-recovery budget. */
export function resetSportsRecoveryState(matchId: string | undefined): void {
  if (matchId === undefined || matchId.trim() === "") return;
  recoveryStates.delete(matchId);
}

export function sportsSourceIdentity(source: { name: string }): string {
  return source.name.trim().toLowerCase();
}

export function sportsRecoveryBackoffMs(attempt: number): number {
  const safeAttempt =
    Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 0;
  const exponential =
    SPORTS_RECOVERY_BACKOFF_BASE_MS * 2 ** Math.min(safeAttempt, 10);
  return Math.min(
    SPORTS_RECOVERY_BACKOFF_MAX_MS,
    Math.max(SPORTS_RECOVERY_BACKOFF_BASE_MS, exponential),
  );
}

export function canAutoSwitchSportsSource(
  matchId: string,
  nowMs: number,
): boolean {
  const state = recoveryStates.get(matchId);
  if (state === undefined) return true;
  state.autoSwitches = state.autoSwitches.filter(
    (timestamp) => nowMs - timestamp < SPORTS_AUTO_SWITCH_WINDOW_MS,
  );
  return state.autoSwitches.length < SPORTS_AUTO_SWITCH_MAX;
}

export function recordSportsAutoSwitch(matchId: string, nowMs: number): void {
  stateFor(matchId).autoSwitches.push(nowMs);
}

export function hasReResolvedSportsSource(
  matchId: string,
  sourceId: string,
): boolean {
  return (
    recoveryStates.get(matchId)?.reResolvedSourceIds.has(sourceId) ?? false
  );
}

export function markSportsSourceReResolved(
  matchId: string,
  sourceId: string,
): void {
  stateFor(matchId).reResolvedSourceIds.add(sourceId);
}

export function markSportsSourceTried(
  matchId: string,
  sourceName: string,
): void {
  stateFor(matchId).triedSourceNames.add(
    sportsSourceIdentity({ name: sourceName }),
  );
}

export function getSportsTriedSourceNames(
  matchId: string,
): ReadonlySet<string> {
  const state = recoveryStates.get(matchId);
  return state === undefined
    ? new Set<string>()
    : new Set(state.triedSourceNames);
}

export function pickNextGreenSportsSource(
  sources: readonly SportsStreamSource[],
  current: {
    id?: string | undefined;
    name?: string | undefined;
    language?: SportsLanguage | null | undefined;
  },
  triedSourceNames: ReadonlySet<string>,
): SportsStreamSource | null {
  const currentId = current.id?.trim() ?? "";
  const currentName =
    current.name === undefined || current.name.trim() === ""
      ? ""
      : sportsSourceIdentity({ name: current.name });
  const eligible: SportsStreamSource[] = [];
  for (const source of sortSportsSources(sources)) {
    if (source.health !== "green") continue;
    if (source.id === currentId) continue;
    const identity = sportsSourceIdentity(source);
    if (currentName !== "" && identity === currentName) continue;
    if (triedSourceNames.has(identity)) continue;
    eligible.push(source);
  }
  const currentLanguage = current.language ?? null;
  if (currentLanguage !== null) {
    const sameLanguage = eligible.find(
      (source) => (source.language ?? null) === currentLanguage,
    );
    if (sameLanguage !== undefined) return sameLanguage;
  }
  return eligible[0] ?? null;
}

export function notifySportsManualSwitch(matchId?: string): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent(SPORTS_MANUAL_SWITCH_EVENT, {
      detail: { matchId: matchId ?? null },
    }),
  );
}

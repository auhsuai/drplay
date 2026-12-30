import i18next from "i18next";
import { isHhpandaGateEnabled } from "./hhpandaGate";
import { showInfoToast } from "./simpleToast";

// App-level one-shot dedupe sets (per running session):
// - transitions: one "half-time started" toast per match/kickoff.
// - enters: one "you opened during half-time" notice per match/kickoff.
const notifiedTransitions = new Set<string>();
const notifiedEnters = new Set<string>();

export interface SportsHalfTimeMatch {
  id: string;
  kickoffUtc?: string | undefined;
  homeTeam: string;
  awayTeam: string;
  status?: string | undefined;
}

export function __resetSportsNotificationForTests(): void {
  notifiedTransitions.clear();
  notifiedEnters.clear();
}

function matchKey(match: SportsHalfTimeMatch): string {
  return `${match.id}|${match.kickoffUtc ?? ""}`;
}

function canNotify(): boolean {
  if (!isHhpandaGateEnabled()) return false;
  return typeof document !== "undefined";
}

/**
 * Toast once when a match transitions to halftime while the app is running
 * (shared gate ON). Safe to call for every merge result.
 */
export function notifySportsHalftimeTransition(
  match: SportsHalfTimeMatch,
): boolean {
  if (!canNotify()) return false;
  const key = matchKey(match);
  if (notifiedTransitions.has(key)) return false;
  notifiedTransitions.add(key);
  showInfoToast(
    i18next.t("sports.halftime_transition", {
      home: match.homeTeam,
      away: match.awayTeam,
    }),
  );
  return true;
}

export function notifySportsHalftimeTransitions(
  matches: readonly SportsHalfTimeMatch[],
): number {
  let count = 0;
  for (const match of matches) {
    if (notifySportsHalftimeTransition(match)) count += 1;
  }
  return count;
}

/**
 * Notice when the user enters the sports root / opens a match during halftime
 * (once per match per session, gate ON). Returns true when a toast was shown.
 */
export function notifySportsHalftimeOnEnter(
  matches: readonly SportsHalfTimeMatch[],
): boolean {
  if (!canNotify()) return false;
  const halftime = matches.filter((match) => match.status === "halftime");
  if (halftime.length === 0) return false;
  const fresh = halftime.find((match) => !notifiedEnters.has(matchKey(match)));
  if (fresh === undefined) return false;
  for (const match of halftime) notifiedEnters.add(matchKey(match));
  showInfoToast(
    i18next.t("sports.halftime_enter", {
      home: fresh.homeTeam,
      away: fresh.awayTeam,
    }),
  );
  return true;
}

import { useEffect, useState } from "react";
import { SPORTS_COUNTDOWN_LONG_MS } from "../utils/sportsFormat";

export const SPORTS_TICK_SECOND_MS = 1_000;
export const SPORTS_TICK_MINUTE_MS = 60_000;

/**
 * Tick cadence for a visible sports row: 1s only for an upcoming match inside
 * the 12h countdown window (before kickoff); every other row updates once a
 * minute. Each mounted (virtualized-visible) card owns its own timer, so
 * off-screen rows never tick at all.
 */
export function sportsTickIntervalMs(
  match: { status: string; kickoff: number },
  nowMs: number,
): number {
  if (
    match.status === "upcoming" &&
    match.kickoff > nowMs &&
    match.kickoff - nowMs <= SPORTS_COUNTDOWN_LONG_MS
  ) {
    return SPORTS_TICK_SECOND_MS;
  }
  return SPORTS_TICK_MINUTE_MS;
}

export function useSportsNow(match: {
  status: string;
  kickoff: number;
}): number {
  const [now, setNow] = useState(() => Date.now());
  const interval = sportsTickIntervalMs(match, now);
  useEffect(() => {
    const id = setInterval(() => {
      setNow(Date.now());
    }, interval);
    return () => {
      clearInterval(id);
    };
  }, [interval]);
  return now;
}

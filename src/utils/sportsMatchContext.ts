export type SportsMatchContextItemId =
  "watch" | "record" | "stop_record" | "schedule" | "cancel_schedule";

/**
 * Context-menu rows appropriate for the match state:
 * - live/halftime: watch live + record (or stop when already recording)
 * - upcoming: watch live (detail) + schedule add/cancel
 * - finished: none
 */
export function buildSportsMatchContextItemIds(
  match: { status: string; kickoff?: number | undefined },
  _nowMs: number,
  state: { hasRecording: boolean; hasActiveSchedule: boolean },
): SportsMatchContextItemId[] {
  if (match.status === "finished") return [];
  if (match.status === "live" || match.status === "halftime") {
    return state.hasRecording ? ["watch", "stop_record"] : ["watch", "record"];
  }
  if (match.status === "upcoming") {
    return state.hasActiveSchedule
      ? ["watch", "cancel_schedule"]
      : ["watch", "schedule"];
  }
  return [];
}

import { sportsLatencySeconds } from "./sportsFormat";

export type SportsTranslate = (
  key: string,
  options?: Record<string, unknown>,
) => string;

export function buildAutoSwitchToastMessage(
  t: SportsTranslate,
  input: {
    from: string;
    to: string;
    latencyMs: number | null | undefined;
  },
): string {
  const seconds = sportsLatencySeconds(input.latencyMs);
  const latency =
    seconds === null ? "" : ` · ${t("sports.playback.latency", { seconds })}`;
  return t("sports.playback.switching_source", {
    name: input.to,
    from: input.from,
    to: input.to,
    latency,
  });
}

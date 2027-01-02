import { LoaderCircle } from "lucide-react";
import { useTranslation } from "react-i18next";
import { sportsLatencySeconds } from "../../utils/sportsFormat";

export type SportsLivePlaybackStatus = "connecting" | "buffering" | null;

export interface SportsLiveBadgeProps {
  clock?: string | null | undefined;
  matchStatus?: string | null | undefined;
  scoreHome?: number | null | undefined;
  scoreAway?: number | null | undefined;
  playbackStatus?: SportsLivePlaybackStatus | undefined;
  latencyMs?: number | null | undefined;
  tone?: "default" | "dark";
  className?: string | undefined;
}

/** LIVE pill + match clock + live-stream loading status, shared by all surfaces. */
export function SportsLiveBadge({
  clock,
  matchStatus,
  scoreHome = null,
  scoreAway = null,
  playbackStatus = null,
  latencyMs = null,
  tone = "default",
  className,
}: SportsLiveBadgeProps) {
  const { t } = useTranslation();
  const hasScore =
    matchStatus !== "upcoming" &&
    typeof scoreHome === "number" &&
    Number.isFinite(scoreHome) &&
    typeof scoreAway === "number" &&
    Number.isFinite(scoreAway);
  const clockText =
    clock !== undefined && clock !== null && clock.trim() !== ""
      ? clock.trim()
      : matchStatus === "halftime"
        ? t("sports.status.halftime")
        : null;
  const statusText =
    playbackStatus === "connecting"
      ? t("sports.playback.connecting")
      : playbackStatus === "buffering"
        ? t("sports.playback.buffering")
        : null;
  const latencySeconds = sportsLatencySeconds(latencyMs);
  const latencyText =
    latencySeconds === null
      ? null
      : t("sports.playback.latency", { seconds: latencySeconds });
  const clockClass =
    tone === "dark" ? "text-white" : "text-gray-900 dark:text-white";
  const statusClass =
    tone === "dark" ? "text-white/80" : "text-gray-500 dark:text-gray-400";
  return (
    <span
      data-testid="sports-live-badge"
      className={`inline-flex items-center gap-1.5 min-w-0${
        className === undefined ? "" : ` ${className}`
      }`}
    >
      <span className="shrink-0 rounded bg-red-500 px-1.5 py-0.5 text-[10px] font-bold leading-none tracking-wide text-white">
        {t("sports.playback.live")}
      </span>
      {hasScore ? (
        <span
          data-testid="sports-live-score"
          className={`shrink-0 text-xs font-bold tabular-nums ${clockClass}`}
        >
          {scoreHome} - {scoreAway}
        </span>
      ) : null}
      {clockText !== null ? (
        <span
          data-testid="sports-live-clock"
          className={`shrink-0 text-xs font-semibold tabular-nums ${clockClass}`}
        >
          {clockText}
        </span>
      ) : null}
      {statusText !== null ? (
        <span
          data-testid="sports-live-status"
          role="status"
          aria-live="polite"
          className={`inline-flex items-center gap-1 truncate text-xs ${statusClass}`}
        >
          <LoaderCircle
            data-testid="sports-live-spinner"
            className="w-3 h-3 shrink-0 animate-spin"
            aria-hidden="true"
          />
          {statusText}
        </span>
      ) : null}
      {latencyText !== null ? (
        <span
          data-testid="sports-live-latency"
          className={`shrink-0 text-xs tabular-nums ${statusClass}`}
        >
          {latencyText}
        </span>
      ) : null}
    </span>
  );
}

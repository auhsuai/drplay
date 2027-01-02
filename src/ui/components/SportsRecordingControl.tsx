import { useState } from "react";
import { Circle, CircleAlert, Square } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  activeRecordingForMatch,
  useSportsRecordingStore,
} from "../../store/sportsRecordingStore";
import { captureError } from "../../utils/errorLog";
import {
  formatRecordingElapsed,
  formatRecordingSize,
  SportsRecordingError,
  startSportsRecording,
  stopSportsRecordingWithFeedback,
} from "../../utils/sportsRecording";
import { showErrorToast } from "../../utils/simpleToast";

export interface SportsRecordingControlProps {
  matchId: string;
  matchName: string;
  sourceId?: string | undefined;
  homeTeam?: string | undefined;
  awayTeam?: string | undefined;
  leagueName?: string | undefined;
  kickoffUtc?: string | undefined;
  scoreHome?: number | undefined;
  scoreAway?: number | undefined;
  /** Render the idle button as a labelled pill (e.g. "Record match"). */
  showIdleLabel?: boolean | undefined;
  testId?: string | undefined;
}

/**
 * Record toggle for one live sports match. Idle: record icon (uses the
 * current source when provided, otherwise the best green source). Active: red
 * dot + elapsed + size with a click-to-stop action. Recording state comes from
 * the global store/Rust session, so it survives navigation and unmounts.
 */
export function SportsRecordingControl({
  matchId,
  matchName,
  sourceId,
  homeTeam,
  awayTeam,
  leagueName,
  kickoffUtc,
  scoreHome,
  scoreAway,
  showIdleLabel = false,
  testId = "sports-record-button",
}: SportsRecordingControlProps) {
  const { t } = useTranslation();
  const active = useSportsRecordingStore((state) =>
    activeRecordingForMatch(state.recordings, matchId),
  );
  const [busy, setBusy] = useState(false);

  const handleClick = (): void => {
    if (busy) return;
    if (active !== undefined) {
      setBusy(true);
      void stopSportsRecordingWithFeedback(active.recordingId).finally(() => {
        setBusy(false);
      });
      return;
    }
    setBusy(true);
    void startSportsRecording({
      matchId,
      matchName,
      ...(sourceId !== undefined ? { sourceId } : {}),
      ...(homeTeam !== undefined ? { homeTeam } : {}),
      ...(awayTeam !== undefined ? { awayTeam } : {}),
      ...(leagueName !== undefined ? { leagueName } : {}),
      ...(kickoffUtc !== undefined ? { kickoffUtc } : {}),
      ...(scoreHome !== undefined ? { scoreHome } : {}),
      ...(scoreAway !== undefined ? { scoreAway } : {}),
    })
      .catch((error: unknown) => {
        void captureError({
          level: "warn",
          source: "sportsRecordingControl",
          message: `sports-recording-start-failed:${
            error instanceof Error ? error.name : "unknown"
          }`,
        });
        showErrorToast(
          error instanceof SportsRecordingError &&
            error.rustCode === "disk_full"
            ? t("sports.recording.disk_full_start")
            : t("sports.recording.start_failed"),
        );
      })
      .finally(() => {
        setBusy(false);
      });
  };

  const idleClass = showIdleLabel
    ? "inline-flex items-center gap-1.5 rounded-full border border-gray-200 dark:border-[#33343a] bg-white dark:bg-[#2a2b2f] px-3 py-1.5 text-xs font-medium text-gray-700 dark:text-gray-200 hover:border-red-300 hover:text-red-600 disabled:opacity-50 disabled:cursor-not-allowed transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary/40"
    : "inline-flex items-center justify-center p-2 rounded-full text-gray-400 hover:bg-gray-100 dark:hover:bg-[#33343a] hover:text-red-500 disabled:opacity-50 disabled:cursor-not-allowed transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary/40";
  const activeClass =
    "shrink-0 inline-flex items-center gap-1.5 rounded-full border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/30 px-2 py-1 text-xs font-semibold tabular-nums text-red-600 dark:text-red-400 hover:bg-red-100 dark:hover:bg-red-950/60 disabled:opacity-50 disabled:cursor-not-allowed transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary/40";

  return (
    <button
      type="button"
      data-testid={testId}
      data-recording={active !== undefined ? "true" : "false"}
      disabled={busy}
      onClick={handleClick}
      aria-label={
        active !== undefined
          ? t("sports.recording.stop")
          : t("sports.recording.start")
      }
      title={
        active !== undefined
          ? t("sports.recording.stop")
          : t("sports.recording.start")
      }
      className={active !== undefined ? activeClass : idleClass}
    >
      {active !== undefined ? (
        <>
          <span
            data-testid="sports-record-dot"
            aria-hidden
            className="w-2 h-2 shrink-0 rounded-full bg-red-500 animate-pulse"
          />
          <span data-testid="sports-record-elapsed">
            {formatRecordingElapsed(active.elapsedMs)}
          </span>
          <span data-testid="sports-record-size">
            {formatRecordingSize(active.size)}
          </span>
          {active.diskLow ? (
            <CircleAlert
              data-testid="sports-record-disk-low"
              aria-label={t("sports.recording.disk_low_label")}
              className="w-3.5 h-3.5 text-amber-500"
            />
          ) : null}
          <Square className="w-3.5 h-3.5 fill-current" aria-hidden />
        </>
      ) : (
        <>
          <Circle className="w-4 h-4" aria-hidden />
          {showIdleLabel ? (
            <span>{t("sports.recording.start_match")}</span>
          ) : null}
        </>
      )}
    </button>
  );
}

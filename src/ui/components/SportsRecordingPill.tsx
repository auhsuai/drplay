import { CircleAlert, Square } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useSportsRecordingStore } from "../../store/sportsRecordingStore";
import {
  formatRecordingElapsed,
  formatRecordingSize,
  stopSportsRecordingWithFeedback,
} from "../../utils/sportsRecording";

/**
 * Global recording pill anchored bottom-right above the PlayerBar. Multiple
 * active matches merge into one pill (one row each) so recording stays
 * visible/controllable while the user watches something else.
 */
export function SportsRecordingPill() {
  const { t } = useTranslation();
  const recordings = useSportsRecordingStore((state) => state.recordings);
  if (recordings.length === 0) return null;

  return (
    <aside
      data-testid="sports-recording-pill"
      aria-label={t("sports.recording.pill_label")}
      className="fixed right-4 bottom-[110px] z-[10000] flex flex-col gap-1.5 rounded-2xl border border-gray-200 dark:border-[#2A2A2A] bg-white/95 dark:bg-[#202124]/95 px-3 py-2 shadow-lg min-w-[220px] max-w-[min(360px,calc(100vw-2rem))]"
    >
      {recordings.map((recording) => (
        <div
          key={recording.recordingId}
          data-testid="sports-recording-pill-row"
          className="flex items-center gap-2 min-w-0"
        >
          <span
            data-testid="sports-recording-pill-dot"
            aria-hidden
            className="w-2 h-2 shrink-0 rounded-full bg-red-500 animate-pulse"
          />
          <div className="min-w-0 flex-1">
            <div
              data-testid="sports-recording-pill-name"
              title={recording.matchName}
              className="truncate text-sm font-medium text-gray-900 dark:text-white"
            >
              {recording.matchName}
            </div>
            <div className="flex items-center gap-1.5 min-w-0 text-xs text-gray-500 dark:text-gray-400">
              <span
                data-testid="sports-recording-pill-elapsed"
                className="tabular-nums"
              >
                {formatRecordingElapsed(recording.elapsedMs)}
              </span>
              <span aria-hidden>·</span>
              <span
                data-testid="sports-recording-pill-size"
                className="tabular-nums"
              >
                {formatRecordingSize(recording.size)}
              </span>
              <span aria-hidden>·</span>
              <span
                data-testid="sports-recording-pill-source"
                title={recording.sourceName}
                className="truncate"
              >
                {recording.sourceName}
              </span>
              {recording.diskLow ? (
                <CircleAlert
                  data-testid="sports-recording-pill-disk-low"
                  aria-label={t("sports.recording.disk_low_label")}
                  className="w-3.5 h-3.5 shrink-0 text-amber-500"
                />
              ) : null}
            </div>
          </div>
          <button
            type="button"
            data-testid="sports-recording-pill-stop"
            aria-label={t("sports.recording.stop")}
            title={t("sports.recording.stop")}
            onClick={() => {
              void stopSportsRecordingWithFeedback(recording.recordingId);
            }}
            className="shrink-0 inline-flex items-center justify-center p-1.5 rounded-full text-red-500 hover:bg-red-50 dark:hover:bg-red-950/40 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary/40"
          >
            <Square className="w-4 h-4 fill-current" aria-hidden />
          </button>
        </div>
      ))}
    </aside>
  );
}

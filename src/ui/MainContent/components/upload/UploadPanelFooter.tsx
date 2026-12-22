import type { TFunction } from "i18next";
import {
  Ban,
  EyeOff,
  ListX,
  Pause,
  Play,
  RotateCcw,
  TriangleAlert,
} from "lucide-react";
import { useEffect, useState } from "react";

import {
  cancelJob,
  clearFinishedJobs,
  pauseJob,
  resumeJob,
  retryJob,
  type UploadJob,
} from "../../../../utils/uploadQueue";
import {
  CANCEL_ALL_CONFIRM_MS,
  isCancelableStatus,
  isFinishedStatus,
} from "./uploadPanelModel";

/**
 * The upload panel's footer (P10): the queue-wide actions, split out of
 * `UploadPanel.tsx` so the panel stays inside the 350-line budget.
 *
 * Icon-only controls with tooltips (`title`), `aria-label`, and an `sr-only`
 * label so the visible row stays compact without losing an accessible name.
 * Left to right: "Cancel all" (armed in place, red, two-step), "Clear
 * completed" (plain), "Retry all" (brand), "Hide upload button" (hides the
 * floating FAB; only offered while the panel was opened from that FAB; uploads
 * keep running and the header X still closes only the panel). "Cancel all"
 * keeps the panel's original
 * two-step contract — cancelling throws away the bytes already sent, so a
 * single stray click must not end a transfer — and its arming state moved
 * with it, keyed by the SET of cancellable ids, so a job finishing while the
 * button is armed still disarms it.
 *
 * "Clear completed" is deliberately NOT red: it removes rows that have nothing
 * left to do (uploaded, cancelled or skipped), never a job that still owes
 * bytes, and never a failure — a failed row is the only route back to retry.
 */
interface UploadPanelFooterProps {
  jobs: UploadJob[];
  onHideFab: () => void;
  /** Only a FAB-opened panel offers to hide that FAB. */
  canHideFab: boolean;
  t: TFunction;
}

const ICON_BUTTON_CLASS =
  "inline-flex items-center justify-center w-9 h-9 rounded-full transition-colors shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary/40";

export function UploadPanelFooter({
  jobs,
  onHideFab,
  canHideFab,
  t,
}: UploadPanelFooterProps) {
  // "Cancel all" is a two-step action, armed in place instead of behind a modal:
  // the panel is not modal (B1), and cancelling cannot resume — the bytes already
  // sent are gone. Arm, flip the label, disarm on its own after 3s / on blur /
  // on Escape.
  //
  // The arm is stored against the SET of cancellable job ids, not a boolean: if
  // those jobs finish (or new ones arrive) while the button is armed, the
  // signature no longer matches and the button silently falls back to its safe
  // label — no effect needed to clean up stale state.
  const cancelable = jobs.filter((job) => isCancelableStatus(job.status));
  const cancelableKey = cancelable.map((job) => job.id).join("|");
  const [armedKey, setArmedKey] = useState<string | null>(null);
  const isCancelAllArmed = armedKey !== null && armedKey === cancelableKey;
  useEffect(() => {
    if (armedKey === null) return;
    const timer = window.setTimeout(() => {
      setArmedKey(null);
    }, CANCEL_ALL_CONFIRM_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [armedKey]);

  // Queue-wide pause/resume: two independent conditions, so a mixed queue
  // offers both buttons at once.
  const active = jobs.filter(
    (job) => job.status === "uploading" || job.status === "queued",
  );
  const paused = jobs.filter((job) => job.status === "paused");

  const failed = jobs.filter((job) => job.status === "failed");
  const hasFinished = jobs.some((job) => isFinishedStatus(job.status));
  const cancelAllLabel = isCancelAllArmed
    ? t("upload.cancel_all_confirm")
    : t("upload.cancel_all");

  const handleCancelAll = () => {
    if (!isCancelAllArmed) {
      setArmedKey(cancelableKey);
      return;
    }
    setArmedKey(null);
    for (const job of cancelable) void cancelJob(job.id);
  };

  return (
    <div className="flex items-center gap-2 px-4 py-2.5 border-t border-gray-200 dark:border-white/10">
      <div className="mr-auto flex items-center gap-2">
        {active.length > 0 && (
          <button
            type="button"
            data-testid="upload-panel-pause-all"
            aria-label={t("upload.pause_all")}
            title={t("upload.pause_all")}
            onClick={() => {
              for (const job of active) void pauseJob(job.id);
            }}
            className={`${ICON_BUTTON_CLASS} text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-[#2a2b2f]`}
          >
            <Pause className="w-4 h-4" aria-hidden="true" />
            <span className="sr-only">{t("upload.pause_all")}</span>
          </button>
        )}
        {paused.length > 0 && (
          <button
            type="button"
            data-testid="upload-panel-resume-all"
            aria-label={t("upload.resume_all")}
            title={t("upload.resume_all")}
            onClick={() => {
              for (const job of paused) void resumeJob(job.id);
            }}
            className={`${ICON_BUTTON_CLASS} text-brand-primary hover:bg-gray-100 dark:hover:bg-[#2a2b2f]`}
          >
            <Play className="w-4 h-4" aria-hidden="true" />
            <span className="sr-only">{t("upload.resume_all")}</span>
          </button>
        )}
        {cancelable.length > 0 && (
          <button
            type="button"
            data-testid="upload-panel-cancel-all"
            aria-label={cancelAllLabel}
            title={cancelAllLabel}
            data-armed={isCancelAllArmed ? "true" : "false"}
            onClick={handleCancelAll}
            onBlur={() => {
              setArmedKey(null);
            }}
            onKeyDown={(e) => {
              // Esc disarms the button (the panel's own Esc handler still
              // closes the panel — that contract is unchanged).
              if (e.key === "Escape") setArmedKey(null);
            }}
            className={`${ICON_BUTTON_CLASS} ${
              isCancelAllArmed
                ? "bg-red-50 dark:bg-red-500/10 text-red-600 dark:text-red-400 ring-2 ring-red-500/60"
                : "text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-500/10"
            }`}
          >
            {isCancelAllArmed ? (
              <TriangleAlert className="w-4 h-4" aria-hidden="true" />
            ) : (
              <Ban className="w-4 h-4" aria-hidden="true" />
            )}
            <span className="sr-only">{cancelAllLabel}</span>
          </button>
        )}
        {hasFinished && (
          <button
            type="button"
            data-testid="upload-panel-clear-finished"
            aria-label={t("upload.clear_finished")}
            title={t("upload.clear_finished")}
            onClick={clearFinishedJobs}
            className={`${ICON_BUTTON_CLASS} text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-[#2a2b2f]`}
          >
            <ListX className="w-4 h-4" aria-hidden="true" />
            <span className="sr-only">{t("upload.clear_finished")}</span>
          </button>
        )}
      </div>
      {failed.length > 0 && (
        <button
          type="button"
          data-testid="upload-panel-retry-all"
          aria-label={t("upload.retry_all")}
          title={t("upload.retry_all")}
          onClick={() => {
            for (const job of failed) void retryJob(job);
          }}
          className={`${ICON_BUTTON_CLASS} text-brand-primary hover:bg-gray-100 dark:hover:bg-[#2a2b2f]`}
        >
          <RotateCcw className="w-4 h-4" aria-hidden="true" />
          <span className="sr-only">{t("upload.retry_all")}</span>
        </button>
      )}
      {canHideFab && (
        <button
          type="button"
          data-testid="upload-panel-hide-fab"
          aria-label={t("upload.hide_fab")}
          title={t("upload.hide_fab")}
          onClick={onHideFab}
          className={`${ICON_BUTTON_CLASS} text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-[#2a2b2f]`}
        >
          <EyeOff className="w-4 h-4" aria-hidden="true" />
          <span className="sr-only">{t("upload.hide_fab")}</span>
        </button>
      )}
    </div>
  );
}

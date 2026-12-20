import type { TFunction } from "i18next";
import { Pause, Play, RotateCcw } from "lucide-react";
import { useEffect, useState } from "react";

import {
  cancelJob,
  clearFinishedJobs,
  enqueueUploads,
  pauseJob,
  resumeJob,
  retryTelegramCopyJob,
  type UploadJob,
} from "../../../../utils/uploadQueue";
import {
  CANCEL_ALL_CONFIRM_MS,
  isCancelableStatus,
  isFinishedStatus,
  retryInput,
} from "./uploadPanelModel";

/**
 * The upload panel's footer (P10): the queue-wide actions, split out of
 * `UploadPanel.tsx` so the panel stays inside the 350-line budget.
 *
 * Moved, not rewritten. Left to right: "Cancel all" (armed in place, red),
 * "Clear completed" (plain), "Retry all" (brand), "Close". "Cancel all" keeps
 * the panel's original two-step contract — cancelling throws away the bytes
 * already sent, so a single stray click must not end a transfer — and its arming
 * state moved with it, keyed by the SET of cancellable ids, so a job finishing
 * while the button is armed still disarms it.
 *
 * "Clear completed" is deliberately NOT red: it removes rows that have nothing
 * left to do (uploaded, cancelled or skipped), never a job that still owes
 * bytes, and never a failure — a failed row is the only route back to retry.
 */
interface UploadPanelFooterProps {
  jobs: UploadJob[];
  onClose: () => void;
  t: TFunction;
}

export function UploadPanelFooter({
  jobs,
  onClose,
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

  const handleCancelAll = () => {
    if (!isCancelAllArmed) {
      setArmedKey(cancelableKey);
      return;
    }
    setArmedKey(null);
    for (const job of cancelable) void cancelJob(job.id);
  };

  return (
    <div className="flex items-center gap-3 px-4 py-3 border-t border-gray-200 dark:border-white/10">
      <div className="mr-auto flex items-center gap-1">
        {active.length > 0 && (
          <button
            type="button"
            data-testid="upload-panel-pause-all"
            aria-label={t("upload.pause_all")}
            onClick={() => {
              for (const job of active) void pauseJob(job.id);
            }}
            className="flex items-center gap-1.5 px-3 py-2 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-[#2a2b2f] rounded-xl transition-colors"
          >
            <Pause className="w-4 h-4" aria-hidden="true" />
            {t("upload.pause_all")}
          </button>
        )}
        {paused.length > 0 && (
          <button
            type="button"
            data-testid="upload-panel-resume-all"
            aria-label={t("upload.resume_all")}
            onClick={() => {
              for (const job of paused) void resumeJob(job.id);
            }}
            className="flex items-center gap-1.5 px-3 py-2 text-sm font-medium text-brand-primary hover:bg-gray-100 dark:hover:bg-[#2a2b2f] rounded-xl transition-colors"
          >
            <Play className="w-4 h-4" aria-hidden="true" />
            {t("upload.resume_all")}
          </button>
        )}
        {cancelable.length > 0 && (
          <button
            type="button"
            data-testid="upload-panel-cancel-all"
            aria-label={
              isCancelAllArmed
                ? t("upload.cancel_all_confirm")
                : t("upload.cancel_all")
            }
            onClick={handleCancelAll}
            onBlur={() => {
              setArmedKey(null);
            }}
            onKeyDown={(e) => {
              // Esc disarms the button (the panel's own Esc handler still
              // closes the panel — that contract is unchanged).
              if (e.key === "Escape") setArmedKey(null);
            }}
            className="px-3 py-2 text-sm font-medium text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-500/10 rounded-xl transition-colors"
          >
            {isCancelAllArmed
              ? t("upload.cancel_all_confirm")
              : t("upload.cancel_all")}
          </button>
        )}
        {hasFinished && (
          <button
            type="button"
            data-testid="upload-panel-clear-finished"
            onClick={clearFinishedJobs}
            className="px-3 py-2 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-[#2a2b2f] rounded-xl transition-colors"
          >
            {t("upload.clear_finished")}
          </button>
        )}
      </div>
      {failed.length > 0 && (
        <button
          type="button"
          data-testid="upload-panel-retry-all"
          aria-label={t("upload.retry_all")}
          onClick={() => {
            for (const job of failed) {
              if (job.kind === "telegramCopy") {
                retryTelegramCopyJob(job);
              } else {
                enqueueUploads([retryInput(job)], job.parentId);
              }
            }
          }}
          className="flex items-center gap-2 px-4 py-2 text-sm font-medium text-brand-primary hover:bg-gray-100 dark:hover:bg-[#2a2b2f] rounded-xl transition-colors"
        >
          <RotateCcw className="w-4 h-4" />
          {t("upload.retry_all")}
        </button>
      )}
      <button
        type="button"
        aria-label={t("common.close")}
        onClick={onClose}
        className="px-5 py-2.5 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-[#2a2b2f] rounded-xl transition-colors"
      >
        {t("common.close")}
      </button>
    </div>
  );
}

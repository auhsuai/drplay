import { useEffect, useRef, useState } from "react";
import type { TFunction } from "i18next";
import { RotateCcw, Upload, X } from "lucide-react";

import { formatBytes } from "../../../utils/formatBytes";
import {
  cancelJob,
  enqueueUploads,
  type UploadFileInput,
  type UploadJob,
} from "../../../utils/uploadQueue";
import { formatUploadEta } from "../../../utils/uploadThroughput";
import { UploadJobRow } from "./upload/UploadJobRow";
import {
  CANCEL_ALL_CONFIRM_MS,
  areAllTerminal,
  hasLiveJobs,
  isCancelableStatus,
  panelTitleState,
  totalProgress,
} from "./upload/uploadPanelModel";

/**
 * The upload panel: the per-file list behind the upload bubble (P7/P8).
 *
 * Mirrors `DownloadPanel` on purpose — same floating card, same
 * header/close/esc affordances, same "closing never stops the job" rule — so the
 * two transfer panels read as one family instead of two designs. The one
 * geometric difference is the edge it is anchored to: uploads take the LEFT
 * column and downloads keep the right one, so a running download panel and a
 * running upload panel can be open at the same time without one covering the
 * other (and neither covers the other's bubble).
 *
 * It is a `role="region"`, not a dialog: there is no backdrop, no focus trap
 * and no `aria-modal` — nothing here takes focus away from the app, and calling
 * it a dialog would promise a modal contract this panel does not implement.
 *
 * What it deliberately does NOT mirror: the download panel's preview/tick mode.
 * An upload has nothing to preview (the files are already on disk and the queue
 * has accepted them), so this panel opens straight onto live jobs.
 */
interface UploadPanelProps {
  open: boolean;
  onClose: () => void;
  jobs: UploadJob[];
  /** Sum of the per-job engine speeds, 0 while nothing is measured. */
  aggregateBytesPerSec: number;
  t: TFunction;
}

/** What a retry re-queues: the same file, handed back with the Drive file id it
 *  already owns so a second `files.create` cannot happen (P6). The session URI
 *  stays inside the queue — it is a write credential and the UI never sees it. */
function retryInput(job: UploadJob): UploadFileInput {
  return {
    filePath: job.filePath,
    fileName: job.fileName,
    mimeType: job.mimeType,
    totalSize: job.totalSize,
    clientGeneratedId: job.fileId,
  };
}

export function UploadPanel({
  open,
  onClose,
  jobs,
  aggregateBytesPerSec,
  t,
}: UploadPanelProps) {
  // Esc closes the panel (same capture-phase handler as DownloadPanel, so no
  // layer behind it reacts to the same press).
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [open, onClose]);

  const title = panelTitleState(jobs);
  const titleText =
    title.kind === "uploading"
      ? t("upload.title_uploading")
      : title.kind === "done"
        ? t("upload.title_done", { done: title.done, total: title.total })
        : t("upload.title_partial", {
            done: title.done,
            total: title.total,
            failed: title.failed,
          });

  // Announce the panel's SETTLED verdict once, when the last job finishes.
  // Announcing on every byte would turn a progress bar into a chatty live
  // region; the visible title already updates, this is for the ears that never
  // see it.
  const allTerminal = areAllTerminal(jobs);
  const wasAllTerminalRef = useRef(false);
  const [announcement, setAnnouncement] = useState("");
  useEffect(() => {
    if (!open) {
      // Remember where we left off so reopening does not replay old news.
      wasAllTerminalRef.current = allTerminal;
      return;
    }
    if (allTerminal && !wasAllTerminalRef.current) setAnnouncement(titleText);
    wasAllTerminalRef.current = allTerminal;
  }, [open, allTerminal, titleText]);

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

  if (!open) return null;

  const doneCount = jobs.filter((job) => job.status === "succeeded").length;
  const failed = jobs.filter((job) => job.status === "failed");
  // Bytes still owed by jobs that are not finished: a cancelled or failed row
  // no longer contributes to "time left".
  const remainingBytes = jobs.reduce((sum, job) => {
    if (job.status === "succeeded" || job.status === "failed") return sum;
    if (job.status === "cancelled") return sum;
    return sum + Math.max(0, job.total - job.uploaded);
  }, 0);
  const eta = formatUploadEta(remainingBytes, aggregateBytesPerSec);
  // Byte-weighted across the queue, and only while something is moving: a
  // finished panel must be free of bars.
  const progress = hasLiveJobs(jobs) ? totalProgress(jobs) : null;

  const handleCancelAll = () => {
    if (!isCancelAllArmed) {
      setArmedKey(cancelableKey);
      return;
    }
    setArmedKey(null);
    for (const job of cancelable) void cancelJob(job.id);
  };

  // The shell declares `role="region"` explicitly, mirroring DownloadPanel's
  // explicit `role="dialog"` and giving the tests a role in the DOM instead of
  // one the browser infers. A named <section> computes to the same role, which
  // is why the a11y rule calls it redundant; declaring it is the point.
  return (
    // eslint-disable-next-line jsx-a11y/no-redundant-roles
    <section
      role="region"
      aria-label={t("upload.title")}
      data-testid="upload-panel"
      className="absolute left-4 bottom-4 z-40 w-[min(92vw,26rem)] max-h-[70%] flex flex-col rounded-2xl bg-white dark:bg-[#1a1b1e] shadow-2xl border border-gray-200 dark:border-white/10 overflow-hidden"
    >
      <div className="flex items-center gap-2 px-4 pt-3 pb-1">
        <Upload className="w-5 h-5 shrink-0 text-brand-primary" />
        <h2
          data-testid="upload-panel-title"
          className="flex-1 min-w-0 truncate text-lg font-bold text-gray-900 dark:text-white"
        >
          {titleText}
        </h2>
        <button
          type="button"
          data-testid="upload-panel-close"
          aria-label={t("common.close")}
          onClick={onClose}
          className="p-1 rounded-full text-gray-400 hover:text-gray-900 dark:hover:text-white transition-colors shrink-0"
        >
          <X className="w-5 h-5" />
        </button>
      </div>

      {/* Height is locked to one 1.5rem line: the speed and the time left come
          and go, and a wrapping meta block used to shove the whole list down
          mid-upload. The bar zone below reserves its 3px the same way, so the
          list never jumps when the aggregate bar appears or disappears. */}
      <div className="flex items-center gap-x-3 h-6 px-4 overflow-hidden text-sm text-gray-600 dark:text-gray-300">
        <span
          data-testid="upload-panel-count"
          className="shrink-0 whitespace-nowrap"
        >
          {t("upload.count", { done: doneCount, total: jobs.length })}
        </span>
        {aggregateBytesPerSec > 0 && (
          <span
            data-testid="upload-panel-speed"
            className="shrink-0 whitespace-nowrap"
          >
            {`${t("upload.speed")}: ${formatBytes(aggregateBytesPerSec)}/s`}
          </span>
        )}
        {eta !== null && (
          <span
            data-testid="upload-panel-eta"
            className="shrink-0 whitespace-nowrap"
          >
            {`${t("upload.eta")}: ${eta}`}
          </span>
        )}
      </div>

      <div className="h-[3px] shrink-0">
        {progress !== null && (
          <div
            data-testid="upload-panel-progress"
            role="progressbar"
            aria-label={t("upload.total_progress")}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={progress.percent}
            className="h-full bg-brand-primary/60 transition-all duration-200"
            style={{ width: `${String(progress.percent)}%` }}
          />
        )}
      </div>

      <div
        data-testid="upload-panel-live"
        role="status"
        aria-live="polite"
        className="sr-only"
      >
        {announcement}
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto pb-2">
        {jobs.length === 0 ? (
          <p
            data-testid="upload-panel-empty"
            role="status"
            className="px-4 py-6 text-sm text-gray-500 dark:text-gray-400"
          >
            {t("upload.queue_empty")}
          </p>
        ) : (
          <ul>
            {jobs.map((job) => (
              <UploadJobRow key={job.id} job={job} t={t} />
            ))}
          </ul>
        )}
      </div>

      <div className="flex items-center gap-3 px-4 py-3 border-t border-gray-200 dark:border-white/10">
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
            className="mr-auto px-3 py-2 text-sm font-medium text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-500/10 rounded-xl transition-colors"
          >
            {isCancelAllArmed
              ? t("upload.cancel_all_confirm")
              : t("upload.cancel_all")}
          </button>
        )}
        {failed.length > 0 && (
          <button
            type="button"
            data-testid="upload-panel-retry-all"
            aria-label={t("upload.retry_all")}
            onClick={() => {
              for (const job of failed) {
                enqueueUploads([retryInput(job)], job.parentId);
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
    </section>
  );
}

import { useEffect } from "react";
import type { TFunction } from "i18next";
import {
  CircleAlert,
  Check,
  File,
  Pause,
  Play,
  RotateCcw,
  Upload,
  X,
} from "lucide-react";

import { formatBytes } from "../../../utils/formatBytes";
import { uploadErrorKey } from "../../../utils/uploadErrors";
import {
  cancelJob,
  enqueueUploads,
  pauseJob,
  resumeJob,
  type UploadFileInput,
  type UploadJob,
  type UploadJobStatus,
} from "../../../utils/uploadQueue";
import { formatUploadEta } from "../../../utils/uploadThroughput";

/**
 * The upload panel: the per-file list behind the upload bubble (P7).
 *
 * Mirrors `DownloadPanel` on purpose — same `role="dialog"` shell, same
 * floating card, same header/close/esc affordances, same "closing never stops
 * the job" rule — so the two transfer panels read as one family instead of two
 * designs. The one geometric difference is the edge it is anchored to: uploads
 * take the LEFT column and downloads keep the right one, so a running download
 * panel and a running upload panel can be open at the same time without one
 * covering the other (and neither covers the other's bubble).
 *
 * What it deliberately does NOT mirror: the download panel's preview/tick mode.
 * An upload has nothing to preview (the files are already on disk and the queue
 * has accepted them), so this panel opens straight onto live jobs.
 *
 * Row controls follow the job's own state machine, never the reverse:
 * `uploading` -> pause + cancel, `paused` -> resume + cancel, `queued` -> cancel,
 * `failed` -> retry, `succeeded`/`cancelled` -> no control at all. Every handler
 * calls the queue's public API; the panel never mutates a job.
 */
interface UploadPanelProps {
  open: boolean;
  onClose: () => void;
  jobs: UploadJob[];
  /** Sum of the per-job engine speeds, 0 while nothing is measured. */
  aggregateBytesPerSec: number;
  t: TFunction;
}

/** Status text, one literal key per state (i18next checks keys at compile
 *  time, so a template-literal key would not type-check). */
function statusLabel(t: TFunction, status: UploadJobStatus): string {
  switch (status) {
    case "queued":
      return t("upload.status.queued");
    case "uploading":
      return t("upload.status.uploading");
    case "paused":
      return t("upload.status.paused");
    case "succeeded":
      return t("upload.status.succeeded");
    case "failed":
      return t("upload.status.failed");
    case "cancelled":
      return t("upload.status.cancelled");
  }
}

/** 0..100, and 0 for a job whose total is not known yet (a 0/0 NaN would be an
 *  invalid style value and leave the bar at its previous width). */
function percentOf(job: UploadJob): number {
  if (job.total <= 0) return 0;
  const ratio = (job.uploaded / job.total) * 100;
  return Math.max(0, Math.min(100, Math.round(ratio)));
}

/** What a retry re-queues: the same file, handed back with the Drive file id it
 *  already owns so a second `files.create` cannot happen (P6). The session URI
 *  stays inside the queue — it is a write credential and the UI never sees it,
 *  so a retry restarts the bytes but cannot duplicate the file. */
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

  return (
    <section
      role="dialog"
      aria-label={t("upload.title")}
      data-testid="upload-panel"
      className="absolute left-4 bottom-4 z-40 w-[min(92vw,26rem)] max-h-[70%] flex flex-col rounded-2xl bg-white dark:bg-[#1a1b1e] shadow-2xl border border-gray-200 dark:border-white/10 overflow-hidden"
    >
      <div className="flex items-center gap-2 px-4 pt-3 pb-1">
        <Upload className="w-5 h-5 shrink-0 text-brand-primary" />
        <h2 className="flex-1 min-w-0 truncate text-lg font-bold text-gray-900 dark:text-white">
          {t("upload.title")}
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

      <div className="flex items-center gap-x-3 gap-y-1 flex-wrap px-4 pb-2 text-sm text-gray-600 dark:text-gray-300">
        <span data-testid="upload-panel-count">
          {`${String(doneCount)} ${t("upload.of")} ${String(jobs.length)}`}
        </span>
        {aggregateBytesPerSec > 0 && (
          <span data-testid="upload-panel-speed">
            {`${t("upload.speed")}: ${formatBytes(aggregateBytesPerSec)}/s`}
          </span>
        )}
        {eta !== null && (
          <span data-testid="upload-panel-eta">
            {`${t("upload.eta")}: ${eta}`}
          </span>
        )}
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
              <li
                key={job.id}
                data-testid={`upload-job-${job.id}`}
                data-status={job.status}
                className="relative"
              >
                <div className="flex items-center gap-2 px-3 py-2">
                  <File className="w-4 h-4 shrink-0 text-gray-500 dark:text-gray-400" />
                  <span
                    className="flex-1 min-w-0 truncate text-sm text-gray-900 dark:text-white"
                    title={job.fileName}
                  >
                    {job.fileName}
                  </span>
                  <span className="shrink-0 text-xs text-gray-500 dark:text-gray-400 tabular-nums">
                    {`${formatBytes(job.uploaded)} / ${formatBytes(job.total)}`}
                  </span>
                  {job.status === "uploading" ? (
                    <span className="shrink-0 text-xs text-gray-500 dark:text-gray-400 tabular-nums">
                      {`${String(percentOf(job))}%`}
                    </span>
                  ) : (
                    <span className="shrink-0 text-xs text-gray-500 dark:text-gray-400">
                      {statusLabel(t, job.status)}
                    </span>
                  )}
                  {job.status === "uploading" &&
                    job.speedBytesPerSec !== undefined &&
                    job.speedBytesPerSec > 0 && (
                      <span className="shrink-0 text-xs text-gray-500 dark:text-gray-400 tabular-nums">
                        {`${formatBytes(job.speedBytesPerSec)}/s`}
                      </span>
                    )}
                  {job.status === "succeeded" && (
                    <Check
                      data-testid={`upload-job-${job.id}-done`}
                      aria-hidden="true"
                      className="w-4 h-4 shrink-0 text-green-600 dark:text-green-400"
                    />
                  )}
                  {job.status === "uploading" && (
                    <button
                      type="button"
                      data-testid={`upload-job-${job.id}-pause`}
                      aria-label={t("upload.pause")}
                      onClick={() => {
                        void pauseJob(job.id);
                      }}
                      className="p-1 rounded-full text-gray-400 hover:text-gray-900 dark:hover:text-white hover:bg-gray-100 dark:hover:bg-[#2a2b2f] transition-colors shrink-0"
                    >
                      <Pause className="w-4 h-4" />
                    </button>
                  )}
                  {job.status === "paused" && (
                    <button
                      type="button"
                      data-testid={`upload-job-${job.id}-resume`}
                      aria-label={t("upload.resume")}
                      onClick={() => {
                        void resumeJob(job.id);
                      }}
                      className="p-1 rounded-full text-gray-400 hover:text-gray-900 dark:hover:text-white hover:bg-gray-100 dark:hover:bg-[#2a2b2f] transition-colors shrink-0"
                    >
                      <Play className="w-4 h-4" />
                    </button>
                  )}
                  {job.status === "failed" && (
                    <button
                      type="button"
                      data-testid={`upload-job-${job.id}-retry`}
                      aria-label={t("upload.retry")}
                      onClick={() => {
                        enqueueUploads([retryInput(job)], job.parentId);
                      }}
                      className="p-1 rounded-full text-gray-400 hover:text-brand-primary hover:bg-gray-100 dark:hover:bg-[#2a2b2f] transition-colors shrink-0"
                    >
                      <RotateCcw className="w-4 h-4" />
                    </button>
                  )}
                  {(job.status === "uploading" ||
                    job.status === "paused" ||
                    job.status === "queued") && (
                    <button
                      type="button"
                      data-testid={`upload-job-${job.id}-cancel`}
                      aria-label={t("upload.cancel")}
                      onClick={() => {
                        void cancelJob(job.id);
                      }}
                      className="p-1 rounded-full text-gray-400 hover:text-red-600 dark:hover:text-red-400 hover:bg-gray-100 dark:hover:bg-[#2a2b2f] transition-colors shrink-0"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  )}
                </div>

                {job.status === "failed" && (
                  <p
                    data-testid={`upload-job-${job.id}-error`}
                    role="alert"
                    className="flex items-start gap-1 px-3 pb-2 -mt-1 text-xs text-red-600 dark:text-red-400"
                  >
                    <CircleAlert
                      aria-hidden="true"
                      className="w-3.5 h-3.5 shrink-0 mt-px"
                    />
                    <span>
                      {t(uploadErrorKey(job.error?.code ?? "unknown"))}
                    </span>
                  </p>
                )}

                {/* Progress bar under the row's bottom edge, the same 3px rail
                    the download panel uses. `role="progressbar"` carries the
                    number so the bar is not colour-only. */}
                <div
                  data-testid={`upload-job-${job.id}-progress`}
                  role="progressbar"
                  aria-label={job.fileName}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={percentOf(job)}
                  className="absolute bottom-0 left-0 h-[3px] bg-brand-primary transition-all duration-200"
                  style={{ width: `${String(percentOf(job))}%` }}
                />
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="flex items-center justify-end gap-3 px-4 py-3 border-t border-gray-200 dark:border-white/10">
        {failed.length > 0 && (
          <button
            type="button"
            data-testid="upload-panel-retry-all"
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
          onClick={onClose}
          className="px-5 py-2.5 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-[#2a2b2f] rounded-xl transition-colors"
        >
          {t("common.close")}
        </button>
      </div>
    </section>
  );
}

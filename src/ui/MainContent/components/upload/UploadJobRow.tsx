import type { TFunction } from "i18next";
import {
  Check,
  CircleAlert,
  CircleMinus,
  File,
  Film,
  Music,
  Pause,
  Play,
  RotateCcw,
  X,
} from "lucide-react";

import { formatBytes } from "../../../../utils/formatBytes";
import { uploadErrorKey } from "../../../../utils/uploadErrors";
import {
  cancelJob,
  pauseJob,
  resumeJob,
  retryJob,
  type UploadJob,
  type UploadJobStatus,
} from "../../../../utils/uploadQueue";
import { iconForMime } from "./uploadFileIcon";
import {
  isFinalizing,
  percentOf,
  showsRowProgress,
  showsSentOfTotal,
} from "./uploadPanelModel";

/**
 * One row of the upload panel (P8), extracted from `UploadPanel.tsx` so the
 * panel can stay inside the 350-line budget.
 *
 * Column order is fixed — icon | name | size | status | buttons — and every
 * value after the name has a fixed width, so a queue of mixed file sizes and
 * mixed states still lines up when scanned vertically. The file name owns all
 * the leftover space (`flex-1 min-w-0 truncate`) because it is the only
 * variable-length column.
 *
 * Row controls follow the job's own state machine, never the reverse:
 * `uploading` -> pause + cancel, `paused` -> resume + cancel, `queued` -> cancel,
 * `failed` -> retry, `succeeded`/`cancelled`/`skipped` -> no control at all.
 * Every handler calls the queue's public API; the row never mutates a job.
 */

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
    case "skipped":
      return t("upload.status.skipped");
  }
}

interface UploadJobRowProps {
  job: UploadJob;
  t: TFunction;
}

/** Static JSX per icon kind: a row only needs the glyph, not the routing. */
function FileTypeIcon({ mimeType }: { mimeType: string }) {
  const icon = iconForMime(mimeType);
  const className = "w-4 h-4 shrink-0 text-gray-500 dark:text-gray-400";
  if (icon === "music") {
    return <Music aria-hidden="true" className={className} />;
  }
  if (icon === "film") {
    return <Film aria-hidden="true" className={className} />;
  }
  return <File aria-hidden="true" className={className} />;
}

export function UploadJobRow({ job, t }: UploadJobRowProps) {
  const percent = percentOf(job);
  // Finalizing: every byte is on Drive, the server is committing the file. A
  // frozen "100%" would look like a hung upload.
  const statusText = isFinalizing(job)
    ? t("upload.status.finalizing")
    : job.status === "uploading"
      ? `${String(percent)}%`
      : statusLabel(t, job.status);
  // One row states the file size once: while sending that is "sent / total",
  // once settled it is the total alone (see `showsSentOfTotal`).
  const sizeText = showsSentOfTotal(job.status)
    ? `${formatBytes(job.uploaded)} / ${formatBytes(job.total)}`
    : formatBytes(job.total);

  return (
    <li
      data-testid={`upload-job-${job.id}`}
      data-status={job.status}
      className="relative"
    >
      <div className="flex items-center gap-2 px-3 py-2">
        <FileTypeIcon mimeType={job.mimeType} />
        <span className="flex-1 min-w-0 flex flex-col" title={job.fileName}>
          <span className="truncate text-sm text-gray-900 dark:text-white">
            {job.fileName}
          </span>
          {job.driveToTelegram !== undefined && (
            <span
              data-testid={`upload-job-${job.id}-target`}
              className="truncate text-xs text-gray-500 dark:text-gray-400"
              title={job.driveToTelegram.targetName}
            >
              → {job.driveToTelegram.targetName}
            </span>
          )}
          {job.partIndex !== undefined && job.partCount !== undefined && (
            <span
              data-testid={`upload-job-${job.id}-part`}
              className="truncate text-xs text-gray-500 dark:text-gray-400"
            >
              {t("upload.part_progress", {
                index: job.partIndex,
                total: job.partCount,
              })}
            </span>
          )}
        </span>
        <span
          data-testid={`upload-job-${job.id}-size`}
          className="w-24 shrink-0 text-right text-xs text-gray-500 dark:text-gray-400 tabular-nums whitespace-nowrap"
        >
          {sizeText}
        </span>
        <span
          data-testid={`upload-job-${job.id}-status`}
          className="w-[4.75rem] shrink-0 truncate text-right text-xs text-gray-500 dark:text-gray-400"
        >
          {statusText}
        </span>
        {/* Trailing controls live in a fixed-width slot: two icon buttons on one
            row and none on the next must not slide the size/status columns. */}
        <div
          data-testid={`upload-job-${job.id}-controls`}
          className="w-14 shrink-0 flex items-center justify-end gap-2"
        >
          {job.status === "succeeded" && (
            <Check
              data-testid={`upload-job-${job.id}-done`}
              aria-hidden="true"
              className="w-4 h-4 shrink-0 text-green-600 dark:text-green-400"
            />
          )}
          {job.status === "skipped" && (
            <CircleMinus
              data-testid={`upload-job-${job.id}-skipped`}
              aria-hidden="true"
              className="w-4 h-4 shrink-0 text-gray-500 dark:text-gray-400"
            />
          )}
          {job.status === "uploading" && (
            <button
              type="button"
              data-testid={`upload-job-${job.id}-pause`}
              aria-label={t("upload.pause")}
              title={t("upload.pause")}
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
              title={t("upload.resume")}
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
              title={t("upload.retry")}
              onClick={() => {
                void retryJob(job);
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
              title={t("upload.cancel")}
              onClick={() => {
                void cancelJob(job.id);
              }}
              className="p-1 rounded-full text-gray-400 hover:text-red-600 dark:hover:text-red-400 hover:bg-gray-100 dark:hover:bg-[#2a2b2f] transition-colors shrink-0"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>
      </div>

      {job.status === "failed" && (
        <p
          data-testid={`upload-job-${job.id}-error`}
          role="alert"
          title={job.error?.message}
          className="flex items-start gap-1 px-3 pb-2 -mt-1 text-xs text-red-600 dark:text-red-400"
        >
          <CircleAlert
            aria-hidden="true"
            className="w-3.5 h-3.5 shrink-0 mt-px"
          />
          <span>{t(uploadErrorKey(job.error?.code ?? "unknown"))}</span>
        </p>
      )}

      {/* Progress rail under the row's bottom edge, the same 3px the download
          panel uses — but only while the number means something. A settled row
          used to keep a 100%-wide rail, which read as a divider between rows. */}
      {showsRowProgress(job.status) && (
        <div
          data-testid={`upload-job-${job.id}-progress`}
          role="progressbar"
          aria-label={job.fileName}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
          className="absolute bottom-0 left-0 h-[3px] bg-brand-primary transition-all duration-200"
          style={{ width: `${String(percent)}%` }}
        />
      )}
    </li>
  );
}

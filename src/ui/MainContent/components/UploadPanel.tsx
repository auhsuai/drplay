import { useEffect, useRef, useState } from "react";
import type { TFunction } from "i18next";
import { Upload, X } from "lucide-react";

import { formatBytes } from "../../../utils/formatBytes";
import type { UploadJob } from "../../../utils/uploadQueue";
import { formatUploadEta } from "../../../utils/uploadThroughput";
import { UploadPanelBody } from "./upload/UploadPanelBody";
import { UploadPanelFooter } from "./upload/UploadPanelFooter";
import {
  areAllTerminal,
  hasLiveJobs,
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
 *
 * P10: once the queue settles the body collapses to one summary line (plus any
 * failed rows) behind a "Show details" toggle — a finished session used to leave
 * one permanent row per file. The collapse is a per-visit view: reopening the
 * panel always starts folded. The queue-wide buttons live in
 * `UploadPanelFooter.tsx`.
 */
interface UploadPanelProps {
  open: boolean;
  onClose: () => void;
  jobs: UploadJob[];
  /** Sum of the per-job engine speeds, 0 while nothing is measured. */
  aggregateBytesPerSec: number;
  t: TFunction;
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

  // P10: the "Show details" flag lives in `UploadPanelBody`, which unmounts with
  // the panel — every reopening starts folded, with no effect to reset it here.

  const title = panelTitleState(jobs);
  // A plural key is chosen by the `count` OPTION, not by the placeholder name:
  // i18next looks up `title_done_one`/`title_done_other` only when `count` is
  // passed. The sentence pluralises on the TOTAL (one of one file), so that is
  // what goes in `count`.
  const titleText =
    title.kind === "uploading"
      ? t("upload.title_uploading")
      : title.kind === "done"
        ? title.skipped > 0
          ? t("upload.title_done_skipped", {
              done: title.done,
              count: title.total,
              skipped: title.skipped,
            })
          : t("upload.title_done", { done: title.done, count: title.total })
        : title.skipped > 0
          ? t("upload.title_partial_skipped", {
              done: title.done,
              count: title.total,
              failed: title.failed,
              skipped: title.skipped,
            })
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

  if (!open) return null;

  const doneCount = jobs.filter((job) => job.status === "succeeded").length;
  // Bytes still owed by jobs that are not finished: a cancelled or failed row
  // no longer contributes to "time left".
  const remainingBytes = jobs.reduce((sum, job) => {
    if (job.status === "succeeded" || job.status === "failed") return sum;
    if (job.status === "cancelled" || job.status === "skipped") return sum;
    return sum + Math.max(0, job.total - job.uploaded);
  }, 0);
  const eta = formatUploadEta(remainingBytes, aggregateBytesPerSec);
  // Byte-weighted across the queue, and only while something is moving: a
  // finished panel must be free of bars.
  const progress = hasLiveJobs(jobs) ? totalProgress(jobs) : null;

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
      <div className="flex items-center gap-x-3 h-6 shrink-0 px-4 overflow-hidden text-sm text-gray-600 dark:text-gray-300">
        <span
          data-testid="upload-panel-count"
          className="shrink-0 whitespace-nowrap"
        >
          {t("upload.count", { done: doneCount, count: jobs.length })}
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
          <UploadPanelBody jobs={jobs} t={t} />
        )}
      </div>

      <UploadPanelFooter jobs={jobs} onClose={onClose} t={t} />
    </section>
  );
}

import type { TFunction } from "i18next";
import { ChevronDown, ChevronUp } from "lucide-react";

import type { PanelSummary } from "./uploadPanelModel";

/**
 * The one line an upload panel shows once its queue has settled (P10).
 *
 * Eleven finished uploads used to leave eleven rows on screen for the rest of
 * the session — the panel grew with history and pushed the footer (and "Retry
 * all") out of reach. When nothing is left to watch, one sentence carries the
 * outcome and the rows move behind "Show details".
 *
 * The toggle is a view, not a job control: it never touches the queue, and the
 * panel resets it to folded every time it is reopened.
 *
 * Two sentences, not one: a clean finish and a finish with casualties are
 * different news, and the partial one has to name the failure count — the rows
 * that still need a decision are exactly the failed ones.
 */
interface UploadPanelSummaryProps {
  summary: PanelSummary;
  /** Files that reached Drive (never the cancelled ones). */
  done: number;
  failed: number;
  skipped: number;
  total: number;
  /** The full list is currently open behind this line. */
  expanded: boolean;
  onToggle: () => void;
  t: TFunction;
}

export function UploadPanelSummary({
  summary,
  done,
  failed,
  skipped,
  total,
  expanded,
  onToggle,
  t,
}: UploadPanelSummaryProps) {
  // `count` is what i18next uses to pick `_one`/`_other`; the sentence counts
  // files, so the total (not the done tally) drives the singular form.
  const text =
    summary === "done"
      ? skipped > 0
        ? t("upload.summary_done_skipped", { count: done, skipped })
        : t("upload.summary_done", { count: done })
      : skipped > 0
        ? t("upload.summary_partial_skipped", {
            done,
            count: total,
            failed,
            skipped,
          })
        : t("upload.summary_partial", { done, count: total, failed });

  return (
    <div className="flex items-center gap-2 px-4 py-3">
      <p
        data-testid="upload-panel-summary"
        className="flex-1 min-w-0 text-sm text-gray-700 dark:text-gray-300"
      >
        {text}
      </p>
      <button
        type="button"
        data-testid="upload-panel-details-toggle"
        aria-expanded={expanded}
        onClick={onToggle}
        className="shrink-0 flex items-center gap-1 px-3 py-1.5 text-sm font-medium text-brand-primary hover:bg-gray-100 dark:hover:bg-[#2a2b2f] rounded-xl transition-colors"
      >
        {expanded ? (
          <ChevronUp aria-hidden="true" className="w-4 h-4" />
        ) : (
          <ChevronDown aria-hidden="true" className="w-4 h-4" />
        )}
        {expanded ? t("upload.hide_details") : t("upload.show_details")}
      </button>
    </div>
  );
}

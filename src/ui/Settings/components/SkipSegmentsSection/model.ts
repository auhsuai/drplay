import i18next from "i18next";
import type { TFunction } from "i18next";
import type { FolderScanSummary } from "../../../../utils/chapters/folderScan";
import {
  SKIP_ACTION_LABEL_KEYS,
  SKIP_ACTIONS,
  SKIP_CATEGORY_LABEL_KEYS,
} from "../../../../utils/skipSegments/types";
import type {
  SkipAction,
  SkipCategory,
} from "../../../../utils/skipSegments/types";

/** Per-category test id, so a cell is addressable without guessing its order. */
export function categoryTestId(category: SkipCategory): string {
  return `skip-segments-category-${category}`;
}

/**
 * Per-category test id for the tri-state control. Distinct from the cell's own
 * id so a test can address "the control in this cell" rather than having to
 * infer it from the cell's children.
 */
export function categoryActionTestId(category: SkipCategory): string {
  return `skip-segments-category-action-${category}`;
}

/**
 * The VISIBLE name span. The control's `aria-label` carries the same words as
 * its accessible name, so a plain text query matches twice; this id is how a
 * test addresses the rendered label rather than the accessible-name copy.
 */
export function categoryNameTestId(category: SkipCategory): string {
  return `skip-segments-category-name-${category}`;
}

/**
 * Category labels come from `SKIP_CATEGORY_LABEL_KEYS`, typed as plain strings
 * by the domain module, so the key cannot narrow to i18next's literal union.
 * The singleton's `defaultValue: key` overload is the same treatment
 * `SkipSegmentsDialog.tsx` and `usePlayerSkipSegments.ts` already give it.
 */
export function categoryLabel(category: SkipCategory): string {
  const key = SKIP_CATEGORY_LABEL_KEYS[category];
  return i18next.t(key, { defaultValue: key });
}

/** Action labels, same string-key treatment as the categories. */
export function actionLabel(action: SkipAction): string {
  const key = SKIP_ACTION_LABEL_KEYS[action];
  return i18next.t(key, { defaultValue: key });
}

/** Narrow the dropdown's plain string back to the union it was built from. */
export function isSkipAction(value: string): value is SkipAction {
  return (SKIP_ACTIONS as readonly string[]).includes(value);
}

/**
 * Accessible name for one cell's control: the category plus the action that is
 * currently selected.
 *
 * Without it every dropdown in the grid is announced identically ("what to do",
 * six times), which is unusable with a screen reader. Built from two translated
 * parts: the locale carries them separately, and the punctuation between them is
 * not locale content.
 */
export function categoryActionAriaLabel(
  categoryName: string,
  actionName: string,
): string {
  return `${categoryName}: ${actionName}`;
}

/**
 * Progress as a whole percent, clamped.
 *
 * `total` is 0 before the listing lands, and a 0/0 division would paint `NaN%`
 * — an invalid style value that leaves the bar at its previous width. A bar at 0
 * is the honest answer for "nothing listed yet".
 */
export function progressPercent(progress: { done: number; total: number }): number {
  if (progress.total <= 0) return 0;
  const ratio = (progress.done / progress.total) * 100;
  return Math.max(0, Math.min(100, Math.round(ratio)));
}

/**
 * The one-line result of a finished scan.
 *
 * The four cache counts are only mentioned when non-zero: a folder that was
 * scanned before legitimately reports "12 already scanned", and padding that
 * with "0 new, 0 changed, 0 removed" would be noise on the common path. A failed
 * or cancelled pass always says so, because silence there would read as success.
 */
export function summaryText(t: TFunction, summary: FolderScanSummary): string {
  if (summary.listFailed) return t("skip_segments.chapter_scan.list_failed");
  const parts: string[] = [];
  if (summary.reused > 0) {
    parts.push(
      t("skip_segments.chapter_scan.result_reused", { count: summary.reused }),
    );
  }
  if (summary.fetched > 0) {
    parts.push(
      t("skip_segments.chapter_scan.result_fetched", {
        count: summary.fetched,
      }),
    );
  }
  if (summary.changed > 0) {
    parts.push(
      t("skip_segments.chapter_scan.result_changed", {
        count: summary.changed,
      }),
    );
  }
  if (summary.removed > 0) {
    parts.push(
      t("skip_segments.chapter_scan.result_removed", {
        count: summary.removed,
      }),
    );
  }
  if (summary.failed > 0) {
    parts.push(
      t("skip_segments.chapter_scan.result_failed", { count: summary.failed }),
    );
  }
  if (summary.cancelled) parts.push(t("skip_segments.chapter_scan.cancelled"));
  // An empty folder reaches here with nothing to report: "0 files" is a real
  // answer and must not render as an empty line.
  if (parts.length === 0) return t("skip_segments.chapter_scan.result_empty");
  return parts.join(" · ");
}

/** Why a scan never produced a summary. */
export function failureText(
  t: TFunction,
  reason: "no-account" | "no-token" | "unknown",
): string {
  if (reason === "no-account") {
    return t("skip_segments.chapter_scan.error_no_account");
  }
  if (reason === "no-token") {
    return t("skip_segments.chapter_scan.error_no_token");
  }
  return t("skip_segments.chapter_scan.error_unknown");
}

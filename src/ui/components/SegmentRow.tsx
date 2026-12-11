import React from "react";
import { Pencil, Trash2 } from "lucide-react";
import { formatTimeInput } from "../../utils/skipSegments/timeInput";
import { SKIP_CATEGORY_STYLE } from "../../utils/skipSegments/types";
import type { SkipSegment } from "../../utils/skipSegments/types";

/** Icon-only row action; the exact string ConfirmDialog uses for its close X. */
const ICON_BUTTON_CLASS =
  "text-gray-400 hover:text-gray-900 dark:hover:text-white p-1 rounded-full transition-colors disabled:opacity-50";

/** Toggle markup copied verbatim from SettingsTab's per-setting switch. */
const TOGGLE_TRACK_CLASS =
  "w-11 h-6 bg-gray-200 dark:bg-[#2A2A2A] peer-focus-visible:ring-2 peer-focus-visible:ring-brand-primary/40 rounded-full peer peer-checked:after:translate-x-full rtl:peer-checked:after:-translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:start-[2px] after:bg-white after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-brand-primary";

/** The category dot: `SKIP_CATEGORY_STYLE.dot` carries colour only, so size lives here. */
export const DOT_CLASS = "w-3 h-3 rounded-full shrink-0";

interface SegmentRowProps {
  segment: SkipSegment;
  categoryLabel: string;
  enabledLabel: string;
  editLabel: string;
  deleteLabel: string;
  disabled: boolean;
  /**
   * Whether the file's own chapter metadata currently outranks this row.
   *
   * The row is NOT disabled or hidden when this is true: it is still stored, still
   * editable and still the user's segment. The badge exists so a band missing
   * from the rail has an explanation on this exact row.
   */
  suppressedByChapter: boolean;
  suppressedLabel: string;
  onToggle: (segment: SkipSegment, next: boolean) => void;
  onEdit: (segment: SkipSegment) => void;
  onDelete: (segment: SkipSegment) => void;
}

/**
 * The suppression badge, reusing the shipped chip language
 * (`SKIP_CATEGORY_STYLE[..].chip` is the same shape) at the small size this row
 * has room for.
 */
const SUPPRESSED_BADGE_CLASS =
  "inline-flex items-center rounded px-1.5 py-0.5 text-[11px] font-medium bg-amber-100 text-amber-900 dark:bg-amber-500/20 dark:text-amber-200";

/** One stored segment: colour dot, label, range, on/off switch, edit, delete. */
export function SegmentRow({
  segment,
  categoryLabel,
  enabledLabel,
  editLabel,
  deleteLabel,
  disabled,
  suppressedByChapter,
  suppressedLabel,
  onToggle,
  onEdit,
  onDelete,
}: SegmentRowProps): React.JSX.Element {
  return (
    <div
      data-testid="skip-segments-row"
      className="flex items-center justify-between gap-4 py-3"
    >
      <div className="flex items-center gap-4 min-w-0">
        <span
          className={`${SKIP_CATEGORY_STYLE[segment.category].dot} ${DOT_CLASS}`}
          aria-hidden="true"
        />
        <div className="min-w-0">
          <p className="text-base font-semibold text-gray-900 dark:text-gray-100 truncate">
            {segment.label ?? categoryLabel}
          </p>
          <p className="text-sm text-gray-500 dark:text-gray-400">
            {formatTimeInput(segment.start)} - {formatTimeInput(segment.end)}
          </p>
        </div>
        {suppressedByChapter && (
          // Not a warning: nothing is wrong and nothing was lost. It explains
          // why this range is not on the rail right now, so the row cannot look
          // like a segment the app is ignoring for no reason.
          <span
            data-testid={`skip-segments-suppressed-${segment.id}`}
            title={suppressedLabel}
            className={`${SUPPRESSED_BADGE_CLASS} shrink-0`}
          >
            {suppressedLabel}
          </span>
        )}
      </div>

      <div className="flex items-center gap-4 shrink-0">
        <label className="relative inline-flex items-center cursor-pointer">
          <span className="sr-only">{enabledLabel}</span>
          <input
            type="checkbox"
            data-testid={`skip-segments-toggle-${segment.id}`}
            checked={segment.enabled}
            disabled={disabled}
            onChange={(e) => {
              onToggle(segment, e.target.checked);
            }}
            className="sr-only peer"
          />
          <div className={TOGGLE_TRACK_CLASS} />
        </label>
        <button
          type="button"
          data-testid={`skip-segments-edit-${segment.id}`}
          aria-label={editLabel}
          title={editLabel}
          disabled={disabled}
          onClick={() => {
            onEdit(segment);
          }}
          className={ICON_BUTTON_CLASS}
        >
          <Pencil className="w-4 h-4" />
        </button>
        <button
          type="button"
          data-testid={`skip-segments-delete-${segment.id}`}
          aria-label={deleteLabel}
          title={deleteLabel}
          disabled={disabled}
          onClick={() => {
            onDelete(segment);
          }}
          className={ICON_BUTTON_CLASS}
        >
          <Trash2 className="w-4 h-4" />
        </button>
      </div>
    </div>
  );
}

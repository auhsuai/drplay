import { formatBytes } from "../../../../utils/formatBytes";
import { UNKNOWN_VALUE_DASH } from "../../../../utils/unknownValue";
import {
  ACCENT_CARD_TINT,
  ACCENT_CARD_TINT_HOVER,
} from "../../hooks/useHighlightFlash";

// Card state precedence mirrors the old nested ternary: flash overrides
// everything (transient ~1s accent cue), then bulk-selection accent, then
// now-playing, then the idle hover palette.
const CARD_STATE_CLASSES = {
  flash:
    "bg-brand-primary/20 dark:bg-brand-primary/30 shadow-lg shadow-black/5",
  selected: `${ACCENT_CARD_TINT} ${ACCENT_CARD_TINT_HOVER}`,
  playing: "bg-gray-100 dark:bg-[#2a2b2f] shadow-sm",
  idle: "bg-[#F8F9FA] dark:bg-[#202124] hover:bg-gray-100 dark:hover:bg-[#2a2b2f]",
} as const;

export function cardStateClass(
  isFlashOn: boolean,
  isSelected: boolean | undefined,
  isCurrent: boolean | undefined,
): string {
  if (isFlashOn) return CARD_STATE_CLASSES.flash;
  if (isSelected) return CARD_STATE_CLASSES.selected;
  if (isCurrent) return CARD_STATE_CLASSES.playing;
  return CARD_STATE_CLASSES.idle;
}

// DriveItem.size is the listing's parsed byte count (number | undefined);
// folders and missing values have none. Malformed values fall back to "—"
// instead of formatBytes' "0 B" (same policy as TrashItemRow.formatSize).
export function formatSizeValue(size?: number): string | undefined {
  if (size === undefined || !Number.isFinite(size)) return undefined;
  return formatBytes(size);
}

export function formatSize(size?: number): string {
  return formatSizeValue(size) ?? UNKNOWN_VALUE_DASH;
}

// Real modifiedTime in the Date column: locale date for every row (folders
// included), undefined for missing/malformed — never a fabricated date (same
// policy as TrashItemRow.formatDeletedDate). Zero-padded day/month
// (01/01/2025, not 1/1/2025); the locale still owns the field order.
export function formatModifiedDateValue(raw?: string): string | undefined {
  if (raw === undefined || raw === "") return undefined;
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return undefined;
  return date.toLocaleDateString(undefined, {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  });
}

export function formatModifiedDate(raw?: string): string {
  return formatModifiedDateValue(raw) ?? UNKNOWN_VALUE_DASH;
}

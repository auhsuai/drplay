import i18next from "i18next";
import {
  SKIP_CATEGORIES,
  SKIP_CATEGORY_LABEL_KEYS,
} from "../../../utils/skipSegments/types";
import type { SkipCategory } from "../../../utils/skipSegments/types";
import { REASON_MESSAGE_KEY } from "./constants";
import type { SaveFailureReason } from "./constants";

export function isSaveFailureReason(
  value: string,
): value is SaveFailureReason {
  return Object.prototype.hasOwnProperty.call(REASON_MESSAGE_KEY, value);
}

/**
 * Category labels come from `SKIP_CATEGORY_LABEL_KEYS`, whose values are typed
 * as plain `string` (that module must not depend on this build's resources), so
 * the key cannot narrow to i18next's literal union through the hook. The
 * `defaultValue: key` overload is i18next's string-key signature and a missing
 * key then falls back to the key itself instead of becoming a type error — the
 * exact treatment `usePlayerSkipSegments` gives the identical map. The
 * component still re-renders on a language change because it calls
 * `useTranslation()`; only the label lookup takes this path.
 */
export function categoryLabel(category: SkipCategory): string {
  const key = SKIP_CATEGORY_LABEL_KEYS[category];
  return i18next.t(key, { defaultValue: key });
}

export function isSkipCategory(value: string): value is SkipCategory {
  return (SKIP_CATEGORIES as readonly string[]).includes(value);
}

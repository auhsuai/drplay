import { ERROR_I18N_KEYS } from "./fields";
import type { FilterError, FilterErrorCode, FilterFieldId } from "./types";

export function makeError(
  code: FilterErrorCode,
  raw: string,
  start: number,
  end: number,
  suggestion: string | null,
  field?: FilterFieldId,
): FilterError {
  return {
    code,
    i18nKey: ERROR_I18N_KEYS[code],
    raw,
    start,
    end,
    severity: "error",
    suggestion,
    field,
  };
}

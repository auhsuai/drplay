export const UNKNOWN_VALUE_DASH = "—";

export type DisplayValue = string | number | null | undefined;

export function isUnknownValueDisplay(value: DisplayValue): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === "number") return !Number.isFinite(value);
  const trimmed = value.trim();
  return trimmed === "" || trimmed === UNKNOWN_VALUE_DASH;
}

export function formatUnknownValue(value: DisplayValue): string {
  if (value === null || value === undefined) return UNKNOWN_VALUE_DASH;
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : UNKNOWN_VALUE_DASH;
  }
  const trimmed = value.trim();
  return trimmed === "" ? UNKNOWN_VALUE_DASH : trimmed;
}

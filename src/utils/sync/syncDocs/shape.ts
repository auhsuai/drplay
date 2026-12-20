// ─── Shape primitives ───────────────────────────────────────────────────────

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

/** A finite optional number, or `null` when it is present but not a number. */
export function optionalFinite(value: unknown): number | undefined | null {
  if (value === undefined) return undefined;
  return isFiniteNumber(value) ? value : null;
}

/** An optional string, or `null` when it is present but not a string. */
export function optionalString(value: unknown): string | undefined | null {
  if (value === undefined) return undefined;
  return typeof value === "string" ? value : null;
}

/** An optional boolean, or `null` when it is present but not a boolean. */
export function optionalBoolean(value: unknown): boolean | undefined | null {
  if (value === undefined) return undefined;
  return typeof value === "boolean" ? value : null;
}

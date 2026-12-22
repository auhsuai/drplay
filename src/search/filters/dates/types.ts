import type { DateBox } from "../types";

export interface DateSpecOk {
  readonly ok: true;
  readonly boxes: readonly DateBox[];
  readonly canonical: string;
  /** True when every component is an exact single value (full date). */
  readonly singleDay: boolean;
  readonly year: number | null;
  readonly month: number | null;
  readonly day: number | null;
}

export interface DateSpecError {
  readonly ok: false;
  readonly code: "INVALID_DATE" | "REVERSED_RANGE";
  readonly suggestion: string | null;
  /** Offending component text (e.g. `32`, `13`, `09-01`) or null for the whole date. */
  readonly part: string | null;
}

export type DateSpecResult = DateSpecOk | DateSpecError;

export type DateComparisonOp = "=" | "<" | "<=" | ">" | ">=";

export interface DateParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
}

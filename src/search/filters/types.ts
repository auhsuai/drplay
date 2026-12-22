import type { MediaKind } from "../../utils/mediaKind";

export type FilterLanguage = "en" | "vi";

export type FilterFieldId =
  | "type"
  | "source"
  | "root"
  | "scope"
  | "added"
  | "modified"
  | "size"
  | "duration"
  | "bitrate"
  | "bitdepth"
  | "samplerate"
  | "quality"
  | "resolution"
  | "codec"
  | "watched"
  | "plays"
  | "recent"
  | "cover"
  | "lyrics"
  | "subtitle"
  | "duplicate"
  | "artist"
  | "album"
  | "year"
  | "genre"
  | "path";

/** Stable column ids; `plays` is exposed as the `playCount` metadata column. */
export type MetadataColumnId = Exclude<FilterFieldId, "plays"> | "playCount";

export type FieldValueKind =
  | "extension"
  | "enum"
  | "number"
  | "duration"
  | "date"
  | "boolean"
  | "capability"
  | "text"
  | "resolution"
  | "recent";

export type NumericUnit = "none" | "bytes" | "kbps" | "bits" | "hz";

export type TextMatchMode = "substring" | "exact";

export interface AliasSet {
  /** Always accepted. Canonical field/operator aliases live here. */
  readonly en: readonly string[];
  /** Extra no-diacritic Vietnamese aliases; accepted only when language is "vi". */
  readonly viExtra: readonly string[];
}

export interface FilterFieldDef {
  readonly id: FilterFieldId;
  readonly kind: FieldValueKind;
  readonly aliases: AliasSet;
  readonly columnId: MetadataColumnId;
  readonly labelKey: string;
  readonly helpKey: string;
  readonly exampleKey: string;
  /** Numeric fields only. */
  readonly unit?: NumericUnit;
  /** Text fields only. */
  readonly textMatch?: TextMatchMode;
  /** Numeric fields whose values must be integers. */
  readonly integer?: boolean;
  /** Date fields only. */
  readonly date?: boolean;
}

export type FilterErrorCode =
  | "UNKNOWN_FIELD"
  | "DIACRITICS_NOT_ALLOWED"
  | "MISSING_VALUE"
  | "MISSING_FIELD"
  | "INVALID_VALUE"
  | "INVALID_DATE"
  | "REVERSED_RANGE"
  | "CONTRADICTION"
  | "UNSUPPORTED_SYNTAX";

export type FilterErrorSeverity = "error";

export type FilterErrorI18nKey =
  | "filters.errors.unknown_field"
  | "filters.errors.diacritics_not_allowed"
  | "filters.errors.did_you_mean"
  | "filters.errors.missing_value"
  | "filters.errors.missing_field"
  | "filters.errors.invalid_date"
  | "filters.errors.reversed_range"
  | "filters.errors.contradiction"
  | "filters.errors.unsupported_syntax";

export interface FilterError {
  readonly code: FilterErrorCode;
  readonly i18nKey: FilterErrorI18nKey;
  readonly raw: string;
  /** Exact wrong-part span to underline (never the whole token when narrower). */
  readonly start: number;
  readonly end: number;
  /** Full token span replaced when applying `suggestion`. */
  readonly replaceStart: number;
  readonly replaceEnd: number;
  readonly severity: FilterErrorSeverity;
  readonly suggestion: string | null;
  readonly field?: FilterFieldId | undefined;
}

export interface SourceSpan {
  readonly raw: string;
  readonly start: number;
  readonly end: number;
}

/** Closed/open-ended interval over non-negative finite numbers (base unit). */
export interface NumericInterval {
  /** null = negative infinity. */
  readonly low: number | null;
  readonly lowInclusive: boolean;
  /** null = positive infinity. */
  readonly high: number | null;
  readonly highInclusive: boolean;
}

export interface DateBox {
  /** Inclusive calendar bounds. null = unbounded. */
  readonly yearMin: number | null;
  readonly yearMax: number | null;
  readonly monthMin: number | null;
  readonly monthMax: number | null;
  readonly dayMin: number | null;
  readonly dayMax: number | null;
}

export interface ResolutionSpec {
  readonly kind: "minHeight" | "exact";
  readonly minHeight?: number;
  readonly width?: number;
  readonly height?: number;
}

export type FieldConstraint =
  | { readonly type: "unknown" }
  | { readonly type: "enum"; readonly values: readonly string[] }
  | { readonly type: "boolean"; readonly values: readonly BooleanFilterValue[] }
  | { readonly type: "text"; readonly values: readonly string[] }
  | { readonly type: "numeric"; readonly intervals: readonly NumericInterval[] }
  | {
      readonly type: "recentAge";
      readonly intervals: readonly NumericInterval[];
    }
  | { readonly type: "date"; readonly boxes: readonly DateBox[] }
  | { readonly type: "resolution"; readonly specs: readonly ResolutionSpec[] };

export type BooleanFilterValue = "true" | "false" | "unknown";

export interface NormalizedCondition {
  readonly type: "field";
  readonly field: FilterFieldId;
  readonly kind: FieldValueKind;
  readonly constraint: FieldConstraint;
  readonly negated: boolean;
  /** Canonical single-line token; re-parses to an equivalent condition. */
  readonly canonical: string;
  readonly source: SourceSpan;
}

export interface TextCondition {
  readonly type: "text";
  readonly text: string;
  readonly quoted: boolean;
  readonly canonical: string;
  readonly source: SourceSpan;
}

export interface ContainCondition {
  readonly type: "contain";
  readonly text: string;
  readonly negated: boolean;
  readonly canonical: string;
  readonly source: SourceSpan;
}

export interface MissingCondition {
  readonly type: "missing";
  readonly field: FilterFieldId;
  readonly negated: boolean;
  readonly canonical: string;
  readonly source: SourceSpan;
}

export type AppliedCondition =
  NormalizedCondition | TextCondition | ContainCondition | MissingCondition;

export interface RawToken {
  readonly raw: string;
  readonly start: number;
  readonly end: number;
  /** True when the token starts with a double quote (phrase token). */
  readonly quoted: boolean;
}

export interface ParsedFilter {
  readonly input: string;
  readonly language: FilterLanguage;
  readonly conditions: readonly AppliedCondition[];
  readonly errors: readonly FilterError[];
  /** Trailing non-whitespace token kept verbatim for the chips input. */
  readonly incompleteToken: RawToken | null;
}

export interface FilterChip {
  readonly id: string;
  readonly text: string;
  readonly condition: AppliedCondition | null;
  readonly error: FilterError | null;
}

export interface ChipsState {
  readonly chips: readonly FilterChip[];
  readonly pendingText: string;
  readonly errors: readonly FilterError[];
}

export interface FilterableItem {
  readonly id: string;
  readonly name?: string | undefined;
  readonly title?: string | null | undefined;
  readonly artist?: string | null | undefined;
  readonly album?: string | null | undefined;
  readonly extension?: string | null | undefined;
  readonly mediaKind?: MediaKind | "image" | null | undefined;
  readonly isFolder?: boolean | undefined;
  readonly source?: string | null | undefined;
  readonly rootId?: string | null | undefined;
  readonly rootName?: string | null | undefined;
  readonly inLibrary?: boolean | undefined;
  readonly inCurrentFolder?: boolean | undefined;
  readonly currentFolderId?: string | null | undefined;
  readonly size?: number | null | undefined;
  readonly modifiedTime?: string | null | undefined;
  readonly modifiedAt?: number | string | Date | null | undefined;
  readonly addedAt?: number | string | Date | null | undefined;
  readonly durationSecs?: number | null | undefined;
  readonly bitrate?: number | null | undefined;
  readonly bitDepth?: number | null | undefined;
  readonly sampleRate?: number | null | undefined;
  readonly codec?: string | null | undefined;
  readonly videoWidth?: number | null | undefined;
  readonly videoHeight?: number | null | undefined;
  readonly watched?: boolean | null | undefined;
  readonly playCount?: number | null | undefined;
  readonly lastPlayedAt?: number | string | Date | null | undefined;
  readonly hasCover?: boolean | null | undefined;
  readonly hasLyrics?: boolean | null | undefined;
  readonly hasSubtitle?: boolean | null | undefined;
  readonly duplicateCount?: number | null | undefined;
  readonly year?: number | null | undefined;
  readonly genre?: string | null | undefined;
  readonly path?: string | null | undefined;
}

export interface EvaluationOptions {
  /** Reference time for `recent:<days>` windows. Defaults to Date.now(). */
  readonly nowMs?: number;
}

export interface FilterEvaluationResult {
  readonly matched: boolean;
  readonly errors: readonly FilterError[];
  readonly appliedConditions: readonly AppliedCondition[];
}

export interface CompiledFilter {
  readonly language: FilterLanguage;
  readonly conditions: readonly AppliedCondition[];
  readonly errors: readonly FilterError[];
  readonly input: string;
}

export interface FilterSetResult<T> {
  readonly matched: readonly T[];
  readonly errors: readonly FilterError[];
  readonly appliedConditions: readonly AppliedCondition[];
}

export type SuggestionKind = "field" | "operator" | "value" | "correction";

export interface SuggestionHighlight {
  /** Inclusive start index into `FilterSuggestion.text`. */
  readonly start: number;
  /** Exclusive end index into `FilterSuggestion.text`. */
  readonly end: number;
}

export interface FilterSuggestion {
  readonly kind: SuggestionKind;
  /** Text that replaces the suggested span. */
  readonly text: string;
  readonly label: string;
  readonly i18nKey: string;
  readonly count?: number | undefined;
  /** Matching or corrected portion of `text`, for UI highlighting. */
  readonly highlight?: SuggestionHighlight | undefined;
  /** Document order for deterministic tie-breaking. */
  readonly order: number;
}

export interface SuggestionResult {
  readonly suggestions: readonly FilterSuggestion[];
  readonly replaceStart: number;
  readonly replaceEnd: number;
  readonly cursorPosAfter: number;
}

export interface AvailableValue {
  readonly value: string;
  readonly label?: string | undefined;
  readonly count?: number | undefined;
}

export type AvailableValuesMap = Partial<
  Record<FilterFieldId, readonly AvailableValue[]>
>;

export interface SuggestionOptions {
  readonly language: FilterLanguage;
  readonly availableValues?: AvailableValuesMap | undefined;
}

export interface ParseOptions {
  readonly language: FilterLanguage;
}

export const DEFAULT_LANGUAGE: FilterLanguage = "en";

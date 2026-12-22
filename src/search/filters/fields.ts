import {
  PLAYABLE_AUDIO_EXTENSIONS,
  PLAYABLE_VIDEO_EXTENSIONS,
} from "../../utils/audioQuery";
import type {
  AliasSet,
  FilterErrorCode,
  FilterErrorI18nKey,
  FilterFieldDef,
  FilterFieldId,
  FilterLanguage,
  MetadataColumnId,
} from "./types";

const stripDot = (ext: string): string => ext.replace(/^\./, "").toLowerCase();

export const AUDIO_EXTENSIONS: readonly string[] =
  PLAYABLE_AUDIO_EXTENSIONS.map(stripDot);
export const VIDEO_EXTENSIONS: readonly string[] =
  PLAYABLE_VIDEO_EXTENSIONS.map(stripDot);
export const IMAGE_EXTENSIONS: readonly string[] = [
  "jpg",
  "jpeg",
  "png",
  "gif",
  "webp",
  "bmp",
  "avif",
  "svg",
  "heic",
  "tif",
  "tiff",
];

/** Extensions rendered as `type:<name>`. */
export const KNOWN_EXTENSIONS: readonly string[] = [
  ...AUDIO_EXTENSIONS,
  ...VIDEO_EXTENSIONS,
  ...IMAGE_EXTENSIONS,
];

export const KNOWN_MEDIA_KINDS: readonly string[] = [
  "audio",
  "video",
  "image",
  "folder",
];

/** Extensions whose quality tag includes `lossless`. */
export const LOSSLESS_EXTENSIONS: readonly string[] = [
  "flac",
  "wav",
  "aif",
  "aiff",
  "ape",
  "wv",
  "tak",
  "dsf",
  "dff",
];

/** Codecs that count as lossless when the extension is not decisive. */
export const LOSSLESS_CODECS: readonly string[] = [
  "flac",
  "alac",
  "pcm",
  "wavpack",
  "ape",
  "dsd",
  "tak",
  "aiff",
];

export const SOURCE_VALUES: readonly string[] = ["drive", "telegram", "shared"];

export const SCOPE_VALUES: readonly string[] = ["library", "folder"];

export const QUALITY_VALUES: readonly string[] = [
  "flac",
  "wav",
  "aif",
  "aiff",
  "ape",
  "wv",
  "tak",
  "dsf",
  "dff",
  "mp3",
  "ogg",
  "oga",
  "aac",
  "m4a",
  "m4b",
  "opus",
  "wma",
  "lossless",
  "lossy",
  "hires",
];

export const DATE_FIELD_IDS: readonly FilterFieldId[] = ["added", "modified"];

export const NUMERIC_FIELD_IDS: readonly FilterFieldId[] = [
  "size",
  "duration",
  "bitrate",
  "bitdepth",
  "samplerate",
  "year",
  "plays",
];

export const FILTER_OPERATORS = {
  contain: {
    en: ["contain"],
    viExtra: ["chua"],
  },
  notContain: {
    en: ["not_contain"],
    viExtra: ["khong_chua"],
  },
  missing: {
    en: ["missing", "not_has"],
    viExtra: ["chuaro", "thieu"],
  },
  after: {
    en: ["after"],
    viExtra: ["sau"],
  },
  before: {
    en: ["before"],
    viExtra: ["truoc"],
  },
} as const satisfies Record<string, AliasSet>;

export type FilterOperatorId = keyof typeof FILTER_OPERATORS;

export const UNKNOWN_VALUE_ALIASES: AliasSet = {
  en: ["unknown"],
  viExtra: ["chua_ro", "chuaro"],
};

/** Stored in a text constraint to mean "explicitly unknown/empty". */
export const UNKNOWN_TEXT_VALUE = "\u0000unknown";

const TRUE_VALUE_ALIASES: AliasSet = {
  en: ["true", "yes"],
  viExtra: ["co"],
};

const FALSE_VALUE_ALIASES: AliasSet = {
  en: ["false", "no"],
  viExtra: ["khong"],
};

export const VALUE_ALIAS_SETS: readonly {
  readonly canonical: string;
  readonly aliases: AliasSet;
}[] = [
  { canonical: "true", aliases: TRUE_VALUE_ALIASES },
  { canonical: "false", aliases: FALSE_VALUE_ALIASES },
  { canonical: "unknown", aliases: UNKNOWN_VALUE_ALIASES },
  {
    canonical: "audio",
    aliases: { en: ["audio"], viExtra: ["amthanh", "nhac"] },
  },
  {
    canonical: "image",
    aliases: { en: ["image"], viExtra: ["hinhanh", "anh"] },
  },
  {
    canonical: "folder",
    aliases: { en: ["folder", "current"], viExtra: ["thumuc", "hientai"] },
  },
  { canonical: "library", aliases: { en: ["library"], viExtra: ["thuvien"] } },
  { canonical: "drive", aliases: { en: ["drive"], viExtra: [] } },
  { canonical: "google", aliases: { en: ["google"], viExtra: [] } },
  { canonical: "telegram", aliases: { en: ["telegram"], viExtra: [] } },
  { canonical: "shared", aliases: { en: ["shared"], viExtra: [] } },
  {
    canonical: "hires",
    aliases: { en: ["hires", "hi-res", "hi_res"], viExtra: [] },
  },
];

const def = (
  id: FilterFieldId,
  kind: FilterFieldDef["kind"],
  en: readonly string[],
  viExtra: readonly string[],
  extra: Partial<FilterFieldDef> = {},
): FilterFieldDef => ({
  id,
  kind,
  aliases: { en, viExtra },
  columnId: id === "plays" ? "playCount" : id,
  labelKey: `filters.fields.${id}.label`,
  helpKey: `filters.fields.${id}.help`,
  exampleKey: `filters.fields.${id}.example`,
  ...extra,
});

/**
 * Single source of truth for filterable fields and metadata columns.
 * Every canonical id is also its English alias; Vietnamese extra aliases are
 * no-diacritic and only accepted when the parser language is `vi`.
 */
export const FIELD_DEFS: readonly FilterFieldDef[] = [
  def("type", "extension", ["type", "ext", "extension"], ["loai", "dinhdang"]),
  def("source", "enum", ["source"], ["nguon"]),
  def("root", "text", ["root"], [], { textMatch: "exact" }),
  def("scope", "enum", ["scope"], ["phamvi"]),
  def("added", "date", ["added"], ["ngaythem"], { date: true }),
  def("modified", "date", ["modified"], ["ngaysua"], { date: true }),
  def("size", "number", ["size"], ["dungluong"], { unit: "bytes" }),
  def("duration", "duration", ["duration"], ["thoiluong"], { unit: "none" }),
  def("bitrate", "number", ["bitrate", "bit_rate"], [], { unit: "kbps" }),
  def("bitdepth", "number", ["bitdepth", "bit_depth"], ["dosau"], {
    unit: "bits",
    integer: true,
  }),
  def("samplerate", "number", ["samplerate", "sample_rate"], [], {
    unit: "hz",
  }),
  def("quality", "enum", ["quality"], ["chatluong"]),
  def("resolution", "resolution", ["resolution"], ["dophangiai"]),
  def("codec", "text", ["codec"], [], { textMatch: "exact" }),
  def("watched", "boolean", ["watched"], ["danghe"]),
  def(
    "plays",
    "number",
    ["plays", "playcount", "play_count"],
    ["solannghe", "solan"],
    {
      unit: "none",
      integer: true,
      columnId: "playCount",
    },
  ),
  def("recent", "recent", ["recent"], ["gannay"]),
  def("cover", "capability", ["cover"], ["bia"]),
  def("lyrics", "capability", ["lyrics"], ["loi"]),
  def("subtitle", "capability", ["subtitle"], ["phude"]),
  def("duplicate", "boolean", ["duplicate"], ["trung"]),
  def("artist", "text", ["artist"], ["nghesi"], { textMatch: "substring" }),
  def("album", "text", ["album"], [], { textMatch: "substring" }),
  def("year", "number", ["year"], ["nam"], { unit: "none", integer: true }),
  def("genre", "text", ["genre"], ["theloai"], { textMatch: "substring" }),
  def("path", "text", ["path"], ["duongdan"], { textMatch: "substring" }),
];

export const FIELD_IDS: readonly FilterFieldId[] = FIELD_DEFS.map((f) => f.id);

export const METADATA_COLUMN_IDS: readonly MetadataColumnId[] = FIELD_DEFS.map(
  (f) => f.columnId,
);

export const FIELD_BY_ID: Readonly<Record<FilterFieldId, FilterFieldDef>> =
  Object.fromEntries(FIELD_DEFS.map((f) => [f.id, f])) as Record<
    FilterFieldId,
    FilterFieldDef
  >;

export const ERROR_I18N_KEYS = {
  UNKNOWN_FIELD: "filters.errors.unknown_field",
  DIACRITICS_NOT_ALLOWED: "filters.errors.diacritics_not_allowed",
  MISSING_VALUE: "filters.errors.missing_value",
  MISSING_FIELD: "filters.errors.missing_field",
  // The generic invalid-value copy was retired: INVALID_VALUE errors render
  // either their Did-you-mean suggestion or only the wavy wrong-token mark.
  INVALID_VALUE: "filters.errors.did_you_mean",
  INVALID_DATE: "filters.errors.invalid_date",
  REVERSED_RANGE: "filters.errors.reversed_range",
  CONTRADICTION: "filters.errors.contradiction",
  UNSUPPORTED_SYNTAX: "filters.errors.unsupported_syntax",
} as const satisfies Record<FilterErrorCode, FilterErrorI18nKey>;

export interface LanguageAliases {
  /** alias (lowercase) -> canonical value/operator/field */
  readonly fields: ReadonlyMap<string, FilterFieldId>;
  readonly operators: ReadonlyMap<string, FilterOperatorId>;
  readonly values: ReadonlyMap<string, string>;
  /** Operators in limited form, for field lookup suggestions. */
  readonly fieldAliasesList: readonly {
    readonly alias: string;
    readonly field: FilterFieldId;
  }[];
  readonly operatorAliasesList: readonly {
    readonly alias: string;
    readonly operator: FilterOperatorId;
  }[];
}

const aliasCache = new Map<FilterLanguage, LanguageAliases>();

export function acceptedAliases(
  aliases: AliasSet,
  language: FilterLanguage,
): string[] {
  return language === "vi"
    ? [...aliases.en, ...aliases.viExtra]
    : [...aliases.en];
}

export function getLanguageAliases(language: FilterLanguage): LanguageAliases {
  const cached = aliasCache.get(language);
  if (cached !== undefined) return cached;

  const fields = new Map<string, FilterFieldId>();
  const fieldAliasesList: { alias: string; field: FilterFieldId }[] = [];
  for (const field of FIELD_DEFS) {
    const seen = new Set<string>();
    for (const alias of acceptedAliases(field.aliases, language)) {
      if (seen.has(alias)) continue;
      seen.add(alias);
      fields.set(alias, field.id);
      fieldAliasesList.push({ alias, field: field.id });
    }
  }

  const operators = new Map<string, FilterOperatorId>();
  const operatorAliasesList: { alias: string; operator: FilterOperatorId }[] =
    [];
  for (const [op, aliases] of Object.entries(FILTER_OPERATORS) as [
    FilterOperatorId,
    AliasSet,
  ][]) {
    const seen = new Set<string>();
    for (const alias of acceptedAliases(aliases, language)) {
      if (seen.has(alias)) continue;
      seen.add(alias);
      operators.set(alias, op);
      operatorAliasesList.push({ alias, operator: op });
    }
  }

  const values = new Map<string, string>();
  for (const { canonical, aliases } of VALUE_ALIAS_SETS) {
    values.set(canonical, canonical);
    for (const alias of acceptedAliases(aliases, language)) {
      if (!values.has(alias)) values.set(alias, canonical);
    }
  }

  const result: LanguageAliases = {
    fields,
    operators,
    values,
    fieldAliasesList,
    operatorAliasesList,
  };
  aliasCache.set(language, result);
  return result;
}

export function lookupFieldAlias(
  alias: string,
  language: FilterLanguage,
): FilterFieldId | null {
  return getLanguageAliases(language).fields.get(alias.toLowerCase()) ?? null;
}

export function lookupOperatorAlias(
  alias: string,
  language: FilterLanguage,
): FilterOperatorId | null {
  return (
    getLanguageAliases(language).operators.get(alias.toLowerCase()) ?? null
  );
}

/** Canonical alias used in suggestions/chips for a field/operator. */
export function preferredAlias(
  aliases: AliasSet,
  language: FilterLanguage,
): string {
  if (language === "vi" && aliases.viExtra.length > 0)
    return aliases.viExtra[0] ?? aliases.en[0] ?? "";
  return aliases.en[0] ?? aliases.viExtra[0] ?? "";
}

export function isDateField(id: FilterFieldId): boolean {
  return FIELD_BY_ID[id].kind === "date";
}

export function isNumericLikeField(id: FilterFieldId): boolean {
  const kind = FIELD_BY_ID[id].kind;
  return (
    kind === "number" ||
    kind === "duration" ||
    kind === "date" ||
    kind === "recent"
  );
}

export function isBooleanLikeField(id: FilterFieldId): boolean {
  const kind = FIELD_BY_ID[id].kind;
  return kind === "boolean" || kind === "capability";
}

export function isFilterFieldId(value: string): value is FilterFieldId {
  return (
    (FIELD_BY_ID as Record<string, FilterFieldDef | undefined>)[value] !==
    undefined
  );
}

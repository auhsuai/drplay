import {
  AUDIO_EXTENSIONS,
  FIELD_BY_ID,
  FIELD_IDS,
  IMAGE_EXTENSIONS,
  KNOWN_EXTENSIONS,
  KNOWN_MEDIA_KINDS,
  QUALITY_VALUES,
  SCOPE_VALUES,
  SOURCE_VALUES,
  UNKNOWN_TEXT_VALUE,
  VIDEO_EXTENSIONS,
  getLanguageAliases,
} from "./fields";
import { parseDateSpec } from "./dates";
import { parseScalarForField } from "./numeric";
import { didYouMean, maxEditDistance } from "./didyoumean";
import type {
  BooleanFilterValue,
  FilterFieldId,
  FilterLanguage,
  ResolutionSpec,
} from "./types";

export function lookupValueAlias(
  raw: string,
  language: FilterLanguage,
): string | null {
  return getLanguageAliases(language).values.get(raw.toLowerCase()) ?? null;
}

const UNKNOWN_VALUE_LABELS: Readonly<Record<FilterLanguage, string>> = {
  en: "Unknown",
  vi: "Chưa rõ",
};

export function unknownValueLabel(language: FilterLanguage): string {
  return UNKNOWN_VALUE_LABELS[language];
}

export function isUnknownValue(raw: string, language: FilterLanguage): boolean {
  return lookupValueAlias(raw, language) === "unknown";
}

export function canonicalBooleanValue(
  raw: string,
  language: FilterLanguage,
): BooleanFilterValue | null {
  const alias = lookupValueAlias(raw, language);
  return alias === "true" || alias === "false" || alias === "unknown"
    ? alias
    : null;
}

export function canonicalTypeValue(
  raw: string,
  language: FilterLanguage,
): string | null {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "") return null;
  const alias = lookupValueAlias(trimmed, language);
  if (alias !== null) {
    if (alias === "unknown") return "unknown";
    if (
      alias === "audio" ||
      alias === "video" ||
      alias === "image" ||
      alias === "folder"
    ) {
      return alias;
    }
  }
  if (trimmed === "video") return "video";
  const ext = trimmed.replace(/^\./, "");
  if (KNOWN_EXTENSIONS.includes(ext)) return ext;
  return null;
}

export function canonicalSourceValue(
  raw: string,
  language: FilterLanguage,
): string | null {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "") return null;
  const alias = lookupValueAlias(trimmed, language);
  if (alias === "unknown") return "unknown";
  if (alias === "drive" || alias === "google") return "drive";
  if (alias === "telegram") return "telegram";
  if (trimmed === "shared") return "shared";
  return null;
}

export function canonicalScopeValue(
  raw: string,
  language: FilterLanguage,
): string | null {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "") return null;
  const alias = lookupValueAlias(trimmed, language);
  if (alias === "unknown") return "unknown";
  if (alias === "library" || alias === "folder") return alias;
  return null;
}

export function canonicalQualityValue(
  raw: string,
  language: FilterLanguage,
): string | null {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "") return null;
  const alias = lookupValueAlias(trimmed, language);
  if (alias === "unknown") return "unknown";
  if (alias === "hires") return "hires";
  if (QUALITY_VALUES.includes(trimmed))
    return trimmed === "aiff" ? "aif" : trimmed;
  const bitrate = /^(\d+(?:\.\d+)?)\s*(k|kbps)?$/.exec(trimmed);
  if (bitrate !== null) {
    const num = Number(bitrate[1]);
    if (Number.isFinite(num) && num > 0) {
      // Bare numbers in quality are bitrate kbps.
      return `${String(num)}k`;
    }
  }
  return null;
}

export function parseResolutionValue(raw: string): ResolutionSpec | null {
  const trimmed = raw.trim().toLowerCase();
  const p = /^(\d{2,4})p$/.exec(trimmed);
  if (p !== null) {
    const height = Number(p[1]);
    if (height >= 72 && height <= 8640) return { kind: "minHeight", height };
    return null;
  }
  const k = /^(\d)k$/.exec(trimmed);
  if (k !== null) {
    const map: Record<string, number> = { "2": 1440, "4": 2160, "8": 4320 };
    const height = map[k[1] ?? ""];
    if (height !== undefined) return { kind: "minHeight", height };
    return null;
  }
  const wh = /^(\d{2,5})x(\d{2,5})$/.exec(trimmed);
  if (wh !== null) {
    const width = Number(wh[1]);
    const height = Number(wh[2]);
    if (width > 0 && height > 0) return { kind: "exact", width, height };
  }
  return null;
}

export function canonicalResolutionValue(spec: ResolutionSpec): string {
  if (spec.kind === "minHeight" && spec.height !== undefined) {
    return `${String(spec.height)}p`;
  }
  return `${String(spec.width ?? 0)}x${String(spec.height ?? 0)}`;
}

export function isValidCodecValue(raw: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(raw.trim());
}

export function quoteCanonicalValue(text: string): string {
  if (text === "" || /[\s|,":\\]/.test(text) || text.startsWith("-")) {
    return `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  }
  return text;
}

export interface ValueCandidate {
  readonly value: string;
  readonly label: string;
}

export function knownValueCandidates(
  field: FilterFieldId,
  language: FilterLanguage,
): ValueCandidate[] {
  const def = FIELD_BY_ID[field];
  switch (field) {
    case "type":
      return [...KNOWN_MEDIA_KINDS, ...KNOWN_EXTENSIONS].map((value) => ({
        value,
        label: value,
      }));
    case "source":
      return SOURCE_VALUES.map((value) => ({ value, label: value }));
    case "scope":
      return SCOPE_VALUES.map((value) => ({ value, label: value }));
    case "quality":
      return QUALITY_VALUES.map((value) => ({ value, label: value }));
    case "watched":
    case "cover":
    case "lyrics":
    case "subtitle":
    case "duplicate":
      return (["true", "false", "unknown"] as const).map((value) => ({
        value,
        label: value,
      }));
    case "resolution":
      return ["720p", "1080p", "1440p", "2160p", "4k", "4320p", "8k"].map(
        (value) => ({ value, label: value }),
      );
    case "codec":
      return [
        "aac",
        "mp3",
        "flac",
        "opus",
        "vorbis",
        "h264",
        "hevc",
        "av1",
        "vp9",
      ].map((value) => ({ value, label: value }));
    default: {
      void def;
      void language;
      return [];
    }
  }
}

function nearestFrom(raw: string, values: readonly string[]): string | null {
  const matches = didYouMean(
    raw,
    values.map((value, order) => ({ value, label: value, order })),
    maxEditDistance(raw.length),
  );
  return matches[0]?.label ?? null;
}

export function suggestValueReplacement(
  field: FilterFieldId,
  raw: string,
  language: FilterLanguage,
): string | null {
  const def = FIELD_BY_ID[field];
  if (def.kind === "boolean" || def.kind === "capability") {
    const candidates =
      language === "vi"
        ? ["true", "false", "co", "khong", "unknown", "chua_ro"]
        : ["true", "false", "yes", "no", "unknown"];
    return nearestFrom(raw, candidates);
  }
  switch (field) {
    case "type":
      return nearestFrom(raw.replace(/^\./, ""), [
        ...KNOWN_MEDIA_KINDS,
        ...KNOWN_EXTENSIONS,
      ]);
    case "source":
      return nearestFrom(raw, SOURCE_VALUES);
    case "scope":
      return nearestFrom(raw, SCOPE_VALUES);
    case "quality":
      return nearestFrom(raw, QUALITY_VALUES);
    case "resolution":
      return null;
    default:
      return null;
  }
}

/**
 * Suggest a different field when a value clearly parses elsewhere, e.g.
 * `type:50mb` -> `size:50mb`, `size:flac` -> `type:flac`.
 */
export function crossFieldSuggestion(
  currentField: FilterFieldId,
  rawValue: string,
  language: FilterLanguage,
): string | null {
  const raw = rawValue.trim();
  if (raw === "") return null;
  if (currentField !== "type") {
    const typeValue = canonicalTypeValue(raw, language);
    if (typeValue !== null && typeValue !== "unknown") {
      return `type:${typeValue}`;
    }
  }
  const numericOrder: FilterFieldId[] = [
    "size",
    "duration",
    "bitrate",
    "bitdepth",
    "samplerate",
    "year",
    "plays",
  ];
  for (const numericField of numericOrder) {
    if (numericField === currentField) continue;
    const parsed = parseScalarForField(numericField, raw);
    if (parsed !== null) {
      return `${numericField}:${raw.replace(/\s+/g, "")}`;
    }
  }
  if (currentField !== "modified" && currentField !== "added") {
    const date = parseDateSpec(raw);
    if (date.ok) {
      return `modified:${date.canonical}`;
    }
  }
  for (const field of FIELD_IDS) {
    if (field === currentField) continue;
    if (field === "source") {
      const source = canonicalSourceValue(raw, language);
      if (source !== null) return `source:${source}`;
    } else if (field === "scope") {
      const scope = canonicalScopeValue(raw, language);
      if (scope !== null) return `scope:${scope}`;
    } else if (field === "quality") {
      const quality = canonicalQualityValue(raw, language);
      if (quality !== null && quality !== "unknown")
        return `quality:${quality}`;
    } else if (field === "resolution") {
      const res = parseResolutionValue(raw);
      if (res !== null) return `resolution:${canonicalResolutionValue(res)}`;
    }
  }
  return null;
}

export {
  AUDIO_EXTENSIONS,
  IMAGE_EXTENSIONS,
  VIDEO_EXTENSIONS,
  UNKNOWN_TEXT_VALUE,
};

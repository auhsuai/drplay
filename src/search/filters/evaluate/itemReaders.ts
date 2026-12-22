import { normalizeText } from "../../../utils/normalizeText";
import { LOSSLESS_CODECS, LOSSLESS_EXTENSIONS } from "../fields";
import type { FilterableItem, FilterFieldId } from "../types";

export function normalizeExt(ext: string | null | undefined): string | null {
  if (ext === null || ext === undefined) return null;
  const cleaned = ext.trim().toLowerCase().replace(/^\./, "");
  return cleaned === "" ? null : cleaned;
}

export function finiteOrNull(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function timestampMs(
  value: number | string | Date | null | undefined,
): number | null {
  if (value === null || value === undefined) return null;
  let ms: number;
  if (value instanceof Date) {
    ms = value.getTime();
  } else if (typeof value === "number") {
    ms = value;
  } else {
    if (value.trim() === "") return null;
    ms = Date.parse(value);
  }
  return Number.isFinite(ms) ? ms : null;
}

export function normalizedString(
  value: string | null | undefined,
): string | null {
  if (value === null || value === undefined) return null;
  const cleaned = value.trim();
  if (cleaned === "") return null;
  return normalizeText(cleaned);
}

export function readTypeTokens(item: FilterableItem): string[] | null {
  if (item.isFolder === true) return ["folder"];
  const tokens = new Set<string>();
  if (
    item.mediaKind === "audio" ||
    item.mediaKind === "video" ||
    item.mediaKind === "image"
  ) {
    tokens.add(item.mediaKind);
  }
  const ext = normalizeExt(item.extension);
  if (ext !== null) tokens.add(ext);
  return tokens.size === 0 ? null : [...tokens];
}

export function readSourceToken(item: FilterableItem): string | null {
  if (item.source === null || item.source === undefined) return null;
  const source = item.source.trim().toLowerCase();
  if (source === "google" || source === "drive") return "drive";
  if (source === "telegram") return "telegram";
  if (source === "shared") return "shared";
  return null;
}

export function readScope(item: FilterableItem): {
  readonly known: boolean;
  readonly tokens: readonly string[];
} {
  if (item.inLibrary === undefined && item.inCurrentFolder === undefined) {
    return { known: false, tokens: [] };
  }
  const tokens: string[] = [];
  if (item.inLibrary === true) tokens.push("library");
  if (item.inCurrentFolder === true) tokens.push("folder");
  return { known: true, tokens };
}

export function readBooleanValue(
  item: FilterableItem,
  field: FilterFieldId,
): boolean | null {
  switch (field) {
    case "watched":
      return typeof item.watched === "boolean" ? item.watched : null;
    case "cover":
      return typeof item.hasCover === "boolean" ? item.hasCover : null;
    case "lyrics":
      return typeof item.hasLyrics === "boolean" ? item.hasLyrics : null;
    case "subtitle":
      return typeof item.hasSubtitle === "boolean" ? item.hasSubtitle : null;
    case "duplicate": {
      const count = finiteOrNull(item.duplicateCount);
      return count === null ? null : count > 1;
    }
    default:
      return null;
  }
}

export function readNumericValue(
  item: FilterableItem,
  field: FilterFieldId,
): number | null {
  switch (field) {
    case "size":
      return finiteOrNull(item.size);
    case "duration":
      return finiteOrNull(item.durationSecs);
    case "bitrate":
      return finiteOrNull(item.bitrate);
    case "bitdepth":
      return finiteOrNull(item.bitDepth);
    case "samplerate":
      return finiteOrNull(item.sampleRate);
    case "year":
      return finiteOrNull(item.year);
    case "plays":
      return finiteOrNull(item.playCount);
    default:
      return null;
  }
}

export function readQualityTags(item: FilterableItem): string[] | null {
  const ext = normalizeExt(item.extension);
  const codec =
    item.codec === null || item.codec === undefined
      ? null
      : item.codec.trim().toLowerCase() || null;
  const bitrate = finiteOrNull(item.bitrate);
  const bitDepth = finiteOrNull(item.bitDepth);
  const sampleRate = finiteOrNull(item.sampleRate);
  if (ext === null && codec === null && (bitrate === null || bitrate <= 0)) {
    return null;
  }
  const tags = new Set<string>();
  if (ext !== null) tags.add(ext);
  if (codec !== null) tags.add(codec);
  if (bitrate !== null && bitrate > 0) tags.add(`${String(bitrate)}k`);
  const lossless =
    (ext !== null && LOSSLESS_EXTENSIONS.includes(ext)) ||
    (codec !== null && LOSSLESS_CODECS.includes(codec));
  if (lossless) {
    tags.add("lossless");
    if (
      (bitDepth !== null && bitDepth > 16) ||
      (sampleRate !== null && sampleRate > 48000)
    ) {
      tags.add("hires");
    }
  } else {
    tags.add("lossy");
  }
  return [...tags];
}

export function readTextCandidates(
  item: FilterableItem,
  field: FilterFieldId,
): string[] | null {
  if (field === "root") {
    const candidates: string[] = [];
    for (const value of [item.rootId, item.rootName]) {
      const normalized = normalizedString(value);
      if (normalized !== null) candidates.push(normalized);
    }
    return candidates.length === 0 ? null : candidates;
  }
  const raw =
    field === "artist"
      ? item.artist
      : field === "album"
        ? item.album
        : field === "genre"
          ? item.genre
          : field === "path"
            ? item.path
            : field === "codec"
              ? item.codec
              : null;
  const normalized = normalizedString(raw);
  return normalized === null ? null : [normalized];
}

import { datePartsFromTimestamp } from "../dates";
import type { FilterableItem, FilterFieldId } from "../types";
import { DAY_MS } from "./constants";
import {
  finiteOrNull,
  readBooleanValue,
  readNumericValue,
  readQualityTags,
  readScope,
  readSourceToken,
  readTextCandidates,
  readTypeTokens,
  timestampMs,
} from "./itemReaders";

export function isFieldUnknown(
  item: FilterableItem,
  field: FilterFieldId,
  nowMs: number,
): boolean {
  switch (field) {
    case "type":
      return readTypeTokens(item) === null;
    case "source":
      return readSourceToken(item) === null;
    case "root":
      return readTextCandidates(item, "root") === null;
    case "scope":
      return !readScope(item).known;
    case "added":
      return datePartsFromTimestamp(item.addedAt) === null;
    case "modified":
      return datePartsFromTimestamp(item.modifiedAt) === null;
    case "size":
    case "duration":
    case "bitrate":
    case "bitdepth":
    case "samplerate":
    case "year":
    case "plays":
      return readNumericValue(item, field) === null;
    case "quality":
      return readQualityTags(item) === null;
    case "resolution":
      return (
        finiteOrNull(item.videoWidth) === null ||
        finiteOrNull(item.videoHeight) === null
      );
    case "codec":
      return readTextCandidates(item, "codec") === null;
    case "watched":
    case "cover":
    case "lyrics":
    case "subtitle":
    case "duplicate":
      return readBooleanValue(item, field) === null;
    case "recent": {
      const ms = timestampMs(item.lastPlayedAt);
      if (ms === null) return true;
      return !Number.isFinite((nowMs - ms) / DAY_MS);
    }
    case "artist":
    case "album":
    case "genre":
    case "path":
      return readTextCandidates(item, field) === null;
    default:
      return true;
  }
}

export function isFieldMissing(
  item: FilterableItem,
  field: FilterFieldId,
  nowMs: number,
): boolean {
  if (field === "cover" || field === "lyrics" || field === "subtitle") {
    return readBooleanValue(item, field) !== true;
  }
  return isFieldUnknown(item, field, nowMs);
}

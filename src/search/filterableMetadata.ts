import type { CachedMetadata } from "../utils/metadata";
import type { FilterableItem } from "./filters";

function finitePositive(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : undefined;
}

function nonEmpty(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function hasCoverBytes(value: Uint8Array | null | undefined): boolean {
  return value instanceof Uint8Array && value.byteLength > 0;
}

/**
 * Shared metadata decoration for filterable items (display filter, available
 * values aggregation, search decoration). Cache bitrate is bps; the filter
 * evaluator unit is kbps, so the conversion happens here once.
 */
export function applyMetadataToFilterableItem(
  base: FilterableItem,
  meta: CachedMetadata | undefined,
): FilterableItem {
  if (meta === undefined) return base;
  const title = meta.title.trim();
  const artist = meta.artist.trim();
  const album = nonEmpty(meta.album);
  const genre = nonEmpty(meta.genre);
  const year = finitePositive(meta.year);
  const duration = finitePositive(meta.duration);
  const bitrate = finitePositive(meta.bitrate);
  const bitDepth = finitePositive(meta.bitDepth);
  const sampleRate = finitePositive(meta.sampleRate);
  const codec = nonEmpty(meta.codec);
  const videoWidth = finitePositive(meta.videoWidth);
  const videoHeight = finitePositive(meta.videoHeight);
  const hasCover =
    hasCoverBytes(meta.pictureData) || hasCoverBytes(meta.pictureDataFull);
  return {
    ...base,
    ...(title !== "" ? { title } : {}),
    ...(artist !== "" ? { artist } : {}),
    ...(album !== undefined ? { album } : {}),
    ...(genre !== undefined ? { genre } : {}),
    ...(year !== undefined ? { year } : {}),
    ...(duration !== undefined ? { durationSecs: duration } : {}),
    ...(bitrate !== undefined ? { bitrate: Math.round(bitrate / 1000) } : {}),
    ...(bitDepth !== undefined ? { bitDepth } : {}),
    ...(sampleRate !== undefined ? { sampleRate } : {}),
    ...(codec !== undefined ? { codec } : {}),
    ...(videoWidth !== undefined ? { videoWidth } : {}),
    ...(videoHeight !== undefined ? { videoHeight } : {}),
    ...(typeof meta.hasSubtitle === "boolean"
      ? { hasSubtitle: meta.hasSubtitle }
      : {}),
    hasCover,
  };
}

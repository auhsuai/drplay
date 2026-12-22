import type { CachedMetadata } from "../metadata";
import type { MetadataCacheRow } from "../../db/db";
import { CACHE_VERSION } from "../metadata/constants";

export const memoryStore = new Map<string, MetadataCacheRow>();

export function makeEntry(): CachedMetadata {
  return {
    title: "t",
    artist: "a",
    duration: 1,
    durationEstimated: false,
    pictureData: new Uint8Array([1, 2, 3]),
    pictureDataFull: new Uint8Array([9, 9, 9, 9]),
    v: 9,
  };
}

export function makeRealEntry(
  overrides: Partial<CachedMetadata> = {},
): CachedMetadata {
  return {
    title: "Real Title",
    artist: "Real Artist",
    album: "Real Album",
    duration: 60,
    durationEstimated: false,
    pictureData: null,
    pictureDataFull: null,
    v: 8,
    ...overrides,
  };
}

export function putCacheRow(
  key: string,
  data: CachedMetadata,
  version = CACHE_VERSION,
  ts: number = Date.now(),
) {
  memoryStore.set(key, { key, entry: { version, data, ts } });
}

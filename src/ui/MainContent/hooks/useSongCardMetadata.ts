import { useCallback, useEffect, useState } from "react";
import type { RefObject } from "react";
import type { DriveItem } from "../../../types";
import type { CachedMetadata } from "../../../utils/metadata";
import { captureError } from "../../../utils/errorLog";
import {
  useTrackMetadata,
  TRACK_METADATA_DEBOUNCE_MS,
} from "../../../hooks/useTrackMetadata";
import { getMemCacheEntry } from "../../../utils/metadata/cache";
import { readCachedEntry } from "../../../utils/metadata/parse";
import { isTelegramDriveItem } from "../../../utils/telegram";
import { isHhpandaItem } from "../../../utils/hhpandaRoot";

const SONG_CARD_MODULE = "SongCard";
// Mirrors V_PLACEHOLDER (constants.ts). Any v below it is a real parse — the
// same rule searchEngine.isRealCacheEntry uses, so the UI and the search
// index can never disagree about what counts as real metadata.
const V_PLACEHOLDER = 9;

export type SongCardMeta = {
  artist: string | null;
  duration: number;
  durationEstimated: boolean;
  /**
   * True only when REAL metadata resolved. A placeholder (v:9 / provisional)
   * still resolves so the card can render the filename — but it is NOT a
   * completed load, so the duration slot must not claim one.
   */
  loaded: boolean;
  /** Explicit lifecycle outcome (undefined for legacy cached rows). */
  outcome: CachedMetadata["outcome"] | undefined;
  album?: string | undefined;
  genre?: string | undefined;
  year?: number | undefined;
  bitrate?: number | undefined;
  sampleRate?: number | undefined;
  bitDepth?: number | undefined;
  codec?: string | undefined;
  videoWidth?: number | undefined;
  videoHeight?: number | undefined;
  hasSubtitle?: boolean | undefined;
};

function buildSongCardMeta(metadata: CachedMetadata): SongCardMeta {
  // A placeholder is an entry at/past V_PLACEHOLDER (v:9); every real parse
  // carries v:8. Legacy/partial fixtures without a `v` are treated as real
  // (the previous behavior), since only the placeholder marker means "this is
  // not usable metadata".
  const isPlaceholder =
    typeof metadata.v === "number" && metadata.v >= V_PLACEHOLDER;
  const real = !isPlaceholder;
  return {
    artist: metadata.artist || null,
    duration: metadata.duration || 0,
    durationEstimated: metadata.durationEstimated,
    loaded: real,
    outcome: metadata.outcome,
    album: real ? metadata.album : undefined,
    genre: real ? metadata.genre : undefined,
    year: real ? metadata.year : undefined,
    bitrate: real ? metadata.bitrate : undefined,
    sampleRate: real ? metadata.sampleRate : undefined,
    bitDepth: real ? metadata.bitDepth : undefined,
    codec: real ? metadata.codec : undefined,
    videoWidth: real ? metadata.videoWidth : undefined,
    videoHeight: real ? metadata.videoHeight : undefined,
    hasSubtitle: real ? metadata.hasSubtitle : undefined,
  };
}

function sameSongCardMeta(a: SongCardMeta, b: SongCardMeta): boolean {
  return (
    a.artist === b.artist &&
    a.duration === b.duration &&
    a.durationEstimated === b.durationEstimated &&
    a.loaded === b.loaded &&
    a.outcome === b.outcome &&
    a.album === b.album &&
    a.genre === b.genre &&
    a.year === b.year &&
    a.bitrate === b.bitrate &&
    a.sampleRate === b.sampleRate &&
    a.bitDepth === b.bitDepth &&
    a.codec === b.codec &&
    a.videoWidth === b.videoWidth &&
    a.videoHeight === b.videoHeight &&
    a.hasSubtitle === b.hasSubtitle
  );
}

/**
 * SongCard-specific adapter over the shared useTrackMetadata lifecycle:
 * keeps the card-facing API (meta + coverUrl + clearCover) and the card-only
 * behaviors — isFolder guard, 150ms debounce and the per-field setMeta
 * equality check.
 */
export function useSongCardMetadata({
  item,
  token,
  imgRef,
}: {
  item: DriveItem;
  token?: string | null | undefined;
  imgRef: RefObject<HTMLImageElement | null>;
}): {
  meta: SongCardMeta;
  coverUrl: string | null;
  clearCover: () => void;
  /** Re-fetch this card in place (no remount); cache hits stay free. */
  retry: () => void;
} {
  const [meta, setMeta] = useState<SongCardMeta>({
    artist: null,
    duration: 0,
    durationEstimated: false,
    loaded: false,
    outcome: undefined,
  });

  const onMetadata = useCallback(
    (metadata: CachedMetadata) => {
      const newMeta = buildSongCardMeta(metadata);
      setMeta((prev) => (sameSongCardMeta(prev, newMeta) ? prev : newMeta));
    },
    // Deliberately no [item.title]: nothing in this hook reads the title
    // anymore, and SongCard's display name comes from the listing item.
    [],
  );

  const onError = useCallback(
    (error: unknown) => {
      void captureError({
        level: "warn",
        source: SONG_CARD_MODULE,
        message: `metadata-load-failed (fileId=${item.id}): ${error instanceof Error ? error.message : String(error)}`,
      });
    },
    [item.id],
  );

  const isTelegram = isTelegramDriveItem(item);
  const isHhpanda = isHhpandaItem(item);
  const { coverUrl, setCoverUrl, retry } = useTrackMetadata({
    fileId: item.id,
    token,
    size: item.trackInfo?.size,
    md5Checksum: item.trackInfo?.md5Checksum,
    modifiedTime: item.trackInfo?.modifiedTime ?? item.modifiedTime,
    originalName: item.trackInfo?.originalName,
    // Telegram tracks have no Drive metadata fetch path; cached metadata is
    // read below (cache-only, no network) so columns/metadata line stay
    // symmetric with search/display filters when a row exists.
    enabled: !item.isFolder && !!token && !isTelegram && !isHhpanda,
    debounceMs: TRACK_METADATA_DEBOUNCE_MS,
    coverVariant: "thumb",
    imgRef,
    onMetadata,
    onError,
  });

  useEffect(() => {
    if (!isTelegram || item.isFolder) return;
    let cancelled = false;
    const apply = (metadata: CachedMetadata | undefined): void => {
      if (metadata === undefined || cancelled) return;
      const newMeta = buildSongCardMeta(metadata);
      setMeta((prev) => (sameSongCardMeta(prev, newMeta) ? prev : newMeta));
    };
    const mem = getMemCacheEntry(item.id, item.trackInfo?.size);
    if (mem !== undefined) {
      apply(mem);
      return;
    }
    if (typeof indexedDB === "undefined") return;
    void readCachedEntry(item.id, false, item.trackInfo?.size).then(
      (lookup) => {
        if (lookup !== null) apply(lookup.entry);
      },
      () => {
        // readCachedEntry degrades to a miss internally; nothing to surface.
      },
    );
    return () => {
      cancelled = true;
    };
  }, [isTelegram, item.id, item.isFolder, item.trackInfo?.size]);

  const clearCover = useCallback(() => {
    setCoverUrl(null);
  }, [setCoverUrl]);

  return { meta, coverUrl, clearCover, retry };
}

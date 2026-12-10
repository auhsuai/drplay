import { parseBuffer, parseFromTokenizer } from "music-metadata";
import type { IAudioMetadata } from "music-metadata";
import { db } from "../../db/db";
import { captureError } from "../errorLog";
import { getCurrentUserEmail } from "../storageKeys";
import {
  BudgetExceededError,
  DriveRangeTokenizer,
  HEAD_BYTES,
  RANGE_PRIORITY_BACKGROUND,
  RANGE_PRIORITY_PLAYBACK,
  RANGE_PRIORITY_VIEWPORT,
  RangeFetchNetworkError,
  RangeNotSupportedError,
  type RangeFetchPriority,
} from "../driveRangeTokenizer";
import {
  detectFormat,
  walkMp4TopBoxes,
  mpegCbrDurationFromSize,
  type AudioFormat,
} from "../audioFormat";
import { classifyMediaKind, MEDIA_KIND_VIDEO } from "../mediaKind";
import {
  cacheTrackMetadata,
  classifyMetaError,
  getMemCacheEntry,
  mergeFullPicture,
  setMetadataCache,
} from "./cache";
import {
  FALLBACK_AUDIO_FILENAME,
  HEAD_TAG_FETCH_BYTES,
  LARGE_FILE_THRESHOLD,
  METADATA_AUTH_COOLDOWN_MS,
  METADATA_NETWORK_COOLDOWN_MS,
  META_MODULE,
  REAL_METADATA_VERSION,
  TAG_BUDGET_MAX,
  UNKNOWN_ARTIST,
} from "./constants";
import { processCovers } from "./cover";
import { refreshAccessTokenOnce, waitForSwTokenPush } from "./authRecovery";
import type {
  CachedMetadata,
  MetadataFetchPriority,
  MetadataOutcome,
} from "./types";
import {
  hasEmbeddedDurationTag,
  logMetaWarn,
  makePlaceholder,
  stripExtension,
} from "./pipelineHelpers";
import {
  clearNetworkCooldownFor,
  networkCooldownUntil,
  setNetworkCooldown,
} from "./cooldown";
import { readCachedEntry } from "./parse";
import { isMetadataFetchEnabled } from "./settings";
import {
  prefetchAndScanM4aTail,
  prefetchFlacPictureRemainder,
  prefetchM4aTailRange,
  prepareMp3Tokenizer,
} from "./prefetch";
import { fetchWholeFileBytes, FULL_GET_MAX_BYTES } from "./wholeFileBytes";

/**
 * Maps a thrown pipeline error to the explicit lifecycle outcome.
 * - A breaker rejection is GLOBAL: provisional, and NEVER a per-file cooldown.
 * - A cancellation is not a failure: provisional, retry immediately.
 * - Transient network/throttle failures are provisional + cooldown-gated.
 * - A 401 is an AUTH blip (the service worker's token went stale), not a
 *   deterministic failure: provisional + short auth cooldown.
 * - Everything else deterministic (unsupported/http_error/parse/budget) is
 *   final.
 * Exception to "final" for `unsupported`: a Range request answered with 200
 * (server/proxy dropped the Range header) still LABELS the outcome
 * "unsupported", but it is the SERVER's behavior, not this file's — the catch in
 * getTrackMetadataImpl gives it a cooldown instead of a pin.
 */
function outcomeForError(err: unknown): MetadataOutcome {
  if (err instanceof RangeFetchNetworkError) {
    switch (err.kind) {
      case "circuit_open":
        return "circuit_open";
      case "aborted":
        return "cancelled";
      case "timeout":
      case "network":
      case "rate_limited":
        return "transient_failure";
      default:
        return "transient_failure";
    }
  }
  // 401: the SW's access token was stale while Drive itself is healthy (the SW
  // already waited up to 10s for a refresh and retried once). Classifying it as
  // "unsupported" used to PIN a v:9 placeholder for the whole session, so one
  // token blip stripped a track's title/cover until a cache clear/restart.
  if (isAuthError(err)) {
    return "transient_failure";
  }
  return "unsupported";
}

/**
 * True only for the 401 auth-blip case: the proxy refused the request because
 * the service worker's token was stale, not because this file is unfetchable
 * (403/404/416 stay deterministic).
 */
function isAuthError(err: unknown): boolean {
  return err instanceof RangeNotSupportedError && err.status === 401;
}

/**
 * True when the server/proxy answered a Range request with 200, i.e. it DROPPED
 * the Range header and started sending the whole file. That is a statement about
 * the SERVER, not about this file: for a small file the bytes are still there
 * (see wholeFileBytes), and even above the buffer cap the result must not be
 * pinned forever — the server/proxy config can change under a stable fileId.
 */
function isRangeIgnored(err: unknown): boolean {
  return err instanceof RangeNotSupportedError && err.status === 200;
}

/**
 * Per-file cooldown window for a failure, or null when the error must be PINNED
 * instead (deterministic) or punished globally only (circuit_open).
 * - 401 → short METADATA_AUTH_COOLDOWN_MS (covers the SW's own 10s refresh
 *   wait + UPDATE_TOKEN push; never a session-long pin).
 * - timeout / network / rate_limited → METADATA_NETWORK_COOLDOWN_MS (unchanged).
 * - everything else (circuit_open, aborted, deterministic 4xx, parse) → null.
 */
function cooldownMsFor(err: unknown): number | null {
  if (isAuthError(err)) return METADATA_AUTH_COOLDOWN_MS;
  if (
    err instanceof RangeFetchNetworkError &&
    (err.kind === "timeout" ||
      err.kind === "network" ||
      err.kind === "rate_limited")
  ) {
    return METADATA_NETWORK_COOLDOWN_MS;
  }
  return null;
}

/**
 * Maps the caller-facing metadata priority (B5) onto the range-fetch queue
 * priority. Kept here — the only module that builds tokenizers — so neither
 * types.ts nor the range layer has to know about the other's vocabulary.
 */
function toRangePriority(priority: MetadataFetchPriority): RangeFetchPriority {
  switch (priority) {
    case "playback":
      return RANGE_PRIORITY_PLAYBACK;
    case "background":
      return RANGE_PRIORITY_BACKGROUND;
    case "viewport":
      return RANGE_PRIORITY_VIEWPORT;
  }
}

async function getTrackMetadataImpl(
  fileId: string,
  token?: string,
  _size?: number,
  name?: string,
  signal?: AbortSignal,
  forceNetwork: boolean = false,
  /**
   * Called when the persisted cache answered with a STALE row (older than
   * METADATA_CACHE_TTL_MS). The stale entry is still returned to this caller
   * immediately — the callback lets the api layer revalidate it in the
   * background (B8 stale-while-revalidate). Never invoked for forceNetwork
   * reads: that path has no cache read at all.
   */
  onStaleEntry?: (fileId: string) => void,
  /**
   * Queue priority of every range op of this op (B5): the track being played
   * goes before visible cards, which go before background revalidation.
   */
  priority: MetadataFetchPriority = "viewport",
): Promise<CachedMetadata> {
  const rangePriority = toRangePriority(priority);
  // fileId with no cached entry is undefined at runtime — guard it.
  // Size-aware (A2): the same guard shape as api.getTrackMetadata — an entry
  // stored for a different byte size cannot describe this version of the file.
  const memEntry = getMemCacheEntry(fileId, _size);
  if (!forceNetwork && memEntry) {
    return mergeFullPicture(fileId, memEntry);
  }

  const safeName = name ?? FALLBACK_AUDIO_FILENAME;

  // `_size` (NOT the guarded `size` below) is passed through: the size guard
  // must run for any caller that knows the file size, including the ones that
  // are served straight from this cache read before the size<=0 placeholder
  // path.
  const cached = await readCachedEntry(fileId, forceNetwork, _size);
  if (cached) {
    if (cached.stale) onStaleEntry?.(fileId);
    return cached.entry;
  }

  // Phase A: a VIDEO file is not an audio-metadata problem, so it never
  // reaches the pipeline below. music-metadata is an AUDIO tag parser — for
  // .mkv/.mp4 it produces no usable artist/title, and getting there costs a
  // blind 1.5MB head range fetch per mounted card (SongCard / NowPlaying /
  // TrackInfo all mount for the same fileId). Return the filename as the
  // title instead: zero network, zero tokenizer, and a video row can neither
  // crash the UI nor display a garbage artist. Pinned in the memory cache
  // like any other placeholder, so the decision is made once per fileId.
  if (classifyMediaKind(safeName) === MEDIA_KIND_VIDEO) {
    const videoEntry = makePlaceholder(safeName, _size, "unsupported");
    setMetadataCache(fileId, videoEntry);
    return videoEntry;
  }

  const size = _size ?? 0;
  if (size <= 0) {
    // Size unknown: a range fetch is impossible — placeholder without touching
    // the network (Drive does not report a size for this file).
    //
    // NOT pinned in the memory cache (A2): the missing size belongs to THIS
    // caller's view of the file, not to the file. Pinning a placeholder by
    // fileId made every later caller — one that DOES know the real size —
    // treat the file as unparseable until a clear/restart. The placeholder is
    // still returned to this caller (0 network, outcome "unsupported"), so its
    // own render is unchanged; the next caller with a real size fetches.
    return makePlaceholder(safeName, undefined, "unsupported");
  }

  // Settings toggle OFF: no NEW network fetch — the mem/IDB cache reads
  // above already served every cached entry, so existing metadata keeps
  // rendering. The placeholder is returned WITHOUT pinning it (setMetadataCache
  // would shadow every later fetch) and without cooldown/parse/tokenizer, so
  // flipping the toggle back ON re-fetches naturally on the next call.
  // forceNetwork does NOT bypass this: OFF means OFF.
  // C18: the outcome is its own "disabled" — final (never provisional, so the
  // hook does not auto-retry it) and distinct from "unsupported", which would
  // claim this file cannot be parsed.
  if (!isMetadataFetchEnabled()) {
    return makePlaceholder(safeName, size, "disabled");
  }

  // Per-file network cooldown: a re-mount of a file whose last fetch failed
  // returns the placeholder immediately (no network, no cache pinning) until
  // the cooldown expires, then re-fetches naturally. forceNetwork bypasses
  // this so the manual retry always goes to the network.
  if (!forceNetwork) {
    const cooldownUntil = networkCooldownUntil.get(fileId);
    if (cooldownUntil !== undefined) {
      if (cooldownUntil > Date.now()) {
        // Still cooling down: provisional, transient, retryable.
        return makePlaceholder(safeName, size, "transient_failure");
      }
      // Lazy prune: the entry expired — drop it so the map never grows stale.
      networkCooldownUntil.delete(fileId);
    }
  }

  // One auth retry is allowed per logical range op (see RangeChunkFetcher), and
  // it only fires when the refresh hands back a DIFFERENT token: the service
  // worker already waited up to 10s for a refresh and retried the 401 once
  // (public/sw.js), so retrying the SAME token here would only double the
  // upstream GETs. The settle wait covers useServiceWorker's UPDATE_TOKEN
  // postMessage, which runs on the 'token-updated' event AFTER getValidToken
  // resolves — once a truly fresh token exists, retrying is worth it.
  const authRefresh = async (): Promise<boolean> => {
    const refreshed = await refreshAccessTokenOnce(signal);
    if (!refreshed || refreshed.length === 0 || refreshed === (token ?? null)) {
      return false;
    }
    try {
      await waitForSwTokenPush(signal);
    } catch {
      // Only the caller signal can reject this sleep: a deliberate
      // cancellation, not a failure — skip the retry (and the failure log).
      return false;
    }
    return true;
  };

  const isLargeFile = size > LARGE_FILE_THRESHOLD;
  // Fix E: for LARGE files the tokenizer's declared size is clamped to the
  // head region so music-metadata cannot seek the tail (ID3v1 / last-frame
  // Xing / moov-at-end) — a tail seek on a >100MB Drive file is exactly the
  // range fetch that timed out (metadata-fetch-failed storm on 152-297MB
  // files). Everything the app needs from a large file lives in the head:
  // ID3v2 tags + embedded cover + a Xing duration tag (when present).
  // Accepted consequence: no-Xing files — any size, since the slice-3
  // duration:false below — parse to duration 0 /
  // durationEstimated (the UI shows "–" via Fix F instead of a fake time);
  // a moov-at-tail m4a fails its parse (placeholder, no tail fetch).
  // Fix G: large CBR MP3s get their EXACT duration substituted from the real
  // size without opening a real-size tokenizer — see the duration block.
  const parseSize = isLargeFile ? Math.min(size, HEAD_BYTES) : size;

  let format: AudioFormat = "unknown";
  try {
    let tokenizer = new DriveRangeTokenizer(fileId, parseSize, {
      ...(signal ? { abortSignal: signal } : {}),
      authRefresh,
      priority: rangePriority,
    });

    // 2. Head fetch (one blind range request — 1.5MB or the whole file when
    //    smaller): format detection + m4a box walk + a typical ID3v2 tag
    //    body in the SAME request. The old 128KB head made every file whose
    //    tag spilled past it re-fetch the head region from byte 0.
    //
    //    Range-ignored fallback: a 200 answer means the server/proxy dropped
    //    the Range header and sent the WHOLE file. For a file inside the
    //    whole-file cap that is not a failure — the bytes are already here, so
    //    ONE plain GET (no Range) is buffered and everything below parses from
    //    memory instead of through the tokenizer. Above the cap the outcome
    //    stays "unsupported" (see the catch below), just never pinned.
    let wholeFileBytes: Uint8Array | null = null;
    let head: Uint8Array;
    try {
      head = await tokenizer.prefetchHead(
        Math.min(HEAD_TAG_FETCH_BYTES, parseSize),
      );
    } catch (e: unknown) {
      if (!isRangeIgnored(e) || size > FULL_GET_MAX_BYTES) throw e;
      wholeFileBytes = await fetchWholeFileBytes(fileId, signal);
      head = wholeFileBytes.subarray(
        0,
        Math.min(HEAD_TAG_FETCH_BYTES, wholeFileBytes.length),
      );
    }
    format = detectFormat(head, name);

    if (format === "mp3" && wholeFileBytes === null) {
      tokenizer = await prepareMp3Tokenizer(
        tokenizer,
        fileId,
        size,
        head,
        parseSize,
        signal,
        authRefresh,
        rangePriority,
      );
    }

    if (format === "flac" && wholeFileBytes === null) {
      await prefetchFlacPictureRemainder(
        tokenizer,
        fileId,
        size,
        head,
        parseSize,
      );
    }

    if (format === "aac") {
      // ADTS has no embedded tags and music-metadata would scan the whole
      // stream for duration — skip parsing entirely, no further fetch.
      // Unchanged by the whole-file fallback: an ADTS file has nothing to parse
      // even from memory, so the placeholder stays (the byte buffer already
      // spent by the fallback is accepted, not re-fetched).
      const placeholder = makePlaceholder(safeName, size, "unsupported");
      setMetadataCache(fileId, placeholder);
      return placeholder;
    }

    // 2b. Non-faststart m4a (Phase B2): the box walk runs BEFORE the parse.
    //     walkMp4TopBoxes needs only the head, and knowing the layout early
    //     lets us warm the tail in ONE request BEFORE music-metadata's
    //     scanAppendingHeaders EOF probe — the probe then hits the cache
    //     instead of issuing its own ~64 KiB tail range. The authoritative
    //     streamUnplayable decision still comes from the same walk, so the
    //     semantics are unchanged.
    let m4aNonFaststart = false;
    if (format === "m4a" && !isLargeFile) {
      const walk = walkMp4TopBoxes(
        head.subarray(0, Math.min(HEAD_BYTES, head.length)),
        size,
      );
      m4aNonFaststart = walk.mdatBeforeMoov && !walk.moovBeforeMdat;
      // The tail prewarm only serves the parser's EOF probe through the
      // tokenizer; a whole-file buffer (below) needs no range warm-up at all.
      if (m4aNonFaststart && wholeFileBytes === null) {
        await prefetchM4aTailRange(tokenizer, fileId, size);
      }
    }

    // 3. Parse tags/duration from the file via range fetches (moov at the end
    //    of an m4a is reached by ignore()-advancing past mdat — no download).
    //    fileInfo.size rides on the tokenizer; options carry parser behavior.
    //    skipCovers: false lets the parser read embedded cover art through the
    //    tokenizer; if that read blows the fetch budget the text is salvaged
    //    by re-parsing with covers skipped (works for formats whose cover is
    //    read after the tags, e.g. FLAC; ID3v2 reads the whole tag up-front so
    //    a cover that large falls back to the placeholder below).
    let metadata: IAudioMetadata;
    // True when the parse succeeded only after the cover-read budget was
    // exceeded (text salvaged by the skipCovers re-parse) — surfaces as the
    // explicit "partial" outcome instead of a silent success.
    let coverDegraded = false;
    if (wholeFileBytes !== null) {
      // Range ignored ⇒ the WHOLE file is already in RAM: parse the buffer
      // directly instead of walking a tokenizer over a server that would keep
      // answering 200. No tokenizer means no range read and no fetch budget, so
      // coverDegraded can never be true here (there is no budget to degrade):
      // the covers come straight out of the same buffer.
      metadata = await parseBuffer(
        wholeFileBytes,
        { size: wholeFileBytes.length },
        { skipCovers: false, duration: false, skipPostHeaders: true },
      );
    } else {
      try {
        metadata = await parseFromTokenizer(tokenizer, {
          skipCovers: false,
          // duration:false: music-metadata only stream-scans frames for a
          // duration when this flag is set (MpegParser.js:419-421) — that scan
          // is the 51-request/255s range-fetch storm on VBR-no-Xing MP3s.
          // Durations still arrive without it: Xing/LAME are set
          // unconditionally (MpegParser.js:544-551) and CBR is derived from the
          // file size in finalize() (MpegParser.js:298-307, quit at 407-414).
          // Accepted loss: VBR-no-Xing MP3s (and Ogg tail-page scans) report
          // duration 0 / estimated instead of a scan-derived value.
          duration: false,
          // Skips the ID3v1/APE post-header EOF probe (AbstractID3Parser skips
          // it when tags were already found, hasAny()) — the probe range-fetched
          // the REAL file tail (fileInfo.size is the real size on non-clamped
          // files): one extra request per parse, gone. ID3v1-only files (no
          // ID3v2 tag → hasAny() false) still probe and parse their tag.
          skipPostHeaders: true,
        });
      } catch (e: unknown) {
        if (e instanceof BudgetExceededError) {
          coverDegraded = true;
          // Expected degradation, not a failure: the skipCovers retry below
          // salvages the text metadata, so this is informational by design
          // (logMetaWarn pins level "warn" — this site deliberately logs lower).
          await captureError({
            level: "info",
            source: META_MODULE,
            message: `cover-degraded-budget (fileId=${fileId}, size=${String(size)}): cover read exceeded range budget, cover skipped, text metadata kept (entry v:8): ${classifyMetaError(e).message}`,
            kind: "BudgetExceededError",
          });
          // Re-parse with covers skipped on a FRESH tokenizer: the old one has
          // exhausted its fetch budget (even its tail-scan would throw again).
          // A fresh budget plus ignore()-advancing past the cover reads only the
          // tag region — no full-file download. The retry needs the raised
          // TAG_BUDGET_MAX (32MB) budget: skipCovers still parses the whole
          // ID3v2 tag up-front, so a 20-32MB tag blows the 20MB default on the
          // second attempt too and falls to the placeholder.
          // C13: the retry INHERITS what this op already spent, so the whole op
          // stays under TAG_BUDGET_MAX (a fresh 32MB on top of the ~20MB the
          // first tokenizer just burned let one op push ~52MB through the
          // network and thrash the 8MB chunk LRU).
          const retryTokenizer = new DriveRangeTokenizer(fileId, parseSize, {
            ...(signal ? { abortSignal: signal } : {}),
            budgetBytes: TAG_BUDGET_MAX,
            budgetUsedBytes: tokenizer.loadedBytesCount,
            authRefresh,
            priority: rangePriority,
          });
          metadata = await parseFromTokenizer(retryTokenizer, {
            skipCovers: true,
            // Same duration:false rationale as the initial parse above — the
            // retry must not re-introduce the audio-region scan.
            duration: false,
            skipPostHeaders: true,
          });
          // C14: every later step must use the tokenizer that still HAS budget.
          // The exhausted one would throw on its next range op (the m4a tail
          // scan below), turning a degraded cover into a failed fetch.
          tokenizer = retryTokenizer;
        } else {
          throw e;
        }
      }
    }

    const parsedDuration = metadata.format.duration;
    const hasEmbeddedTag = hasEmbeddedDurationTag(head, format);
    // Fix G: for a large CBR MP3 the parser derives the duration from the
    // CLAMPED size (bogus seconds) — unless the head carries a Xing/Info tag.
    // Substitute the exact duration computed from the REAL size instead. The
    // math mirrors music-metadata's finalize() CBR path (same frame-size and
    // samples-per-frame tables, same rounding, same 4 frames the parser
    // walks), so the value equals what a real-size parse would produce — but
    // the tokenizer stays clamped, so music-metadata never range-fetches the
    // tail (ParserFactory scans for ID3v1/APEv2 before parsing even starts).
    // Known limitation: a real ID3v1 tag at the very end of the file is not
    // visible in the clamped view; its 128 bytes are never subtracted, which
    // can shift the frame count by one (≈26ms) on some files.
    const cbrDuration = isLargeFile
      ? mpegCbrDurationFromSize(head, format, size)
      : null;
    const hasRealDuration =
      typeof parsedDuration === "number" &&
      Number.isFinite(parsedDuration) &&
      parsedDuration > 0 &&
      // Fix E: on a clamped parse only an embedded Xing/Info tag yields a
      // trustworthy duration — anything else was derived from the clamped
      // file size (CBR) or the EOF frame count (VBR) and is bogus seconds.
      // Fix G: the size-derived CBR duration above is trusted too.
      (!isLargeFile || hasEmbeddedTag || cbrDuration !== null);
    const trustedDuration = hasEmbeddedTag ? parsedDuration : cbrDuration;

    const entry: CachedMetadata = {
      title: metadata.common.title ?? stripExtension(safeName),
      artist: metadata.common.artist ?? UNKNOWN_ARTIST,
      album: metadata.common.album ?? "",
      duration: hasRealDuration ? (trustedDuration ?? parsedDuration) : 0,
      durationEstimated: !hasRealDuration,
      pictureData: null,
      pictureDataFull: null,
      v: REAL_METADATA_VERSION,
      size,
      // Phase A6: a REAL entry is never provisional. "partial" marks a
      // successful text parse whose cover was degraded by the fetch budget —
      // it must WIN over "no_metadata" (C15): a file that carries no tags AND
      // lost its cover to the budget is still a degraded entry, and reporting
      // it as "no_metadata" hides the lost cover signal. "no_metadata" stays
      // for a valid audio file that simply carries no usable tags (the
      // filename fallback still renders). Both stay usable.
      outcome: coverDegraded
        ? "partial"
        : metadata.common.title === undefined &&
            metadata.common.artist === undefined
          ? "no_metadata"
          : "success",
    };
    if (
      typeof metadata.format.bitrate === "number" &&
      Number.isFinite(metadata.format.bitrate)
    ) {
      entry.bitrate = metadata.format.bitrate;
    }

    // 3b. Cover: compress the embedded picture into a persisted thumb (≤256px)
    //    and a full variant (≤2000px; memory LRU + IDB-persisted when JPEG).
    //    A failing picture NEVER drops the text entry — processCovers warns
    //    and skips, leaving entry v:8 fully populated.
    await processCovers(fileId, entry, metadata.common.picture);

    // 4. m4a faststart check: moov must precede mdat or the file cannot be
    //    streamed progressively (non-faststart). A moov found in the tail
    //    confirms the layout; its absence means no moov anywhere — both are
    //    marked streamUnplayable. SKIPPED for large files (Fix E): their
    //    parse is head-clamped, so a moov-at-tail never exists in this view —
    //    scanning the real tail would re-open the exact timeout the clamp
    //    exists to avoid (streamUnplayable is not marked for them).
    let streamUnplayable = false;
    if (format === "m4a" && !isLargeFile) {
      // The walk must keep seeing the OLD 128KB head window: the blind fetch
      // now covers up to 1.5MB, and a moov reached inside the wider head (a
      // small non-faststart file whose moov sits past 128KB) would flip
      // moovBeforeMdat and silently un-mark files the old contract flagged.
      // Slice 2 keeps the streamUnplayable semantics byte-identical.
      // Phase B2: the SAME walk already ran pre-parse (2b) so the tail could
      // be warmed before the parser's EOF probe — reuse its result instead of
      // walking twice.
      if (m4aNonFaststart) {
        streamUnplayable = true;
        // The cached entry must carry the flag so the player's pre-play gate
        // (usePlayer) sees it without re-parsing; cacheTrackMetadata below
        // persists this entry to memory + IDB.
        entry.streamUnplayable = true;
        // The tail is normally already warm (2b); the scan is the
        // authoritative moov check and reads that warmed region (a cache hit
        // when the prewarm succeeded, a chunked fallback otherwise).
        // C14: skipped when the cover read degraded — the scan only adds a log
        // line (streamUnplayable comes from the box walk on the head, above),
        // and running it on a tokenizer that just salvaged itself out of
        // BudgetExceededError can only re-throw into a noisy
        // `m4a-tail-scan-failed` warn.
        // Whole-file buffer: the file was parsed COMPLETE from RAM, so the scan
        // (a log-only moov confirmation) has nothing left to confirm and would
        // only talk to a server that ignores Range again.
        if (!coverDegraded && wholeFileBytes === null) {
          await prefetchAndScanM4aTail(tokenizer, fileId, size);
        }
      }
    }

    // 5. Non-faststart m4a: persist the flag on the files row so the player
    //    can avoid streaming it (schema field is pre-existing, untouched).
    if (streamUnplayable) {
      try {
        // Compound PK (schema v10): [userEmail, id].
        await db.files.update([getCurrentUserEmail(), fileId], {
          metadata: { format, streamUnplayable: true },
        });
      } catch (e: unknown) {
        await logMetaWarn(
          `files-metadata-write-failed (fileId=${fileId}): ${classifyMetaError(e).message}`,
        );
      }
    }

    // 6. IDB + memory cache (setCache keeps the generation guard + score rules)
    // B09-5: a consumer that aborted while the pipeline was in its CPU phase
    // (parse/cover — neither checks the signal) is already gone, so the late
    // write must be dropped. Otherwise a logout/clear wipe that raced this
    // pipeline gets its row resurrected after the generation bump: setCache
    // reads the generation at CALL time, i.e. the post-bump one.
    if (signal?.aborted === true) {
      return entry;
    }
    cacheTrackMetadata(fileId, entry);
    // A successful fetch voids this file's cooldown: a manual/refresh retry
    // that worked must not leave every non-force caller blocked for the rest
    // of the window.
    clearNetworkCooldownFor(fileId);
    return entry;
  } catch (e: unknown) {
    const outcome = outcomeForError(e);
    const placeholder = makePlaceholder(safeName, size, outcome);
    // A caller abort (scroll unmounted the card mid-fetch) surfaces here as a
    // RangeFetchNetworkError(kind "aborted") — Drive is perfectly healthy.
    // Pinning the 60s cooldown for a deliberate cancellation made the card
    // re-mount as a stuck placeholder for a full minute despite zero network
    // trouble. Return the placeholder to THIS caller only; the next mount
    // re-fetches immediately. Checked BEFORE the failure log: a deliberate
    // abort is not a failure and must not feed metadata-fetch-failed noise.
    if (signal?.aborted === true || outcome === "cancelled") {
      return placeholder;
    }
    await logMetaWarn(
      `metadata-fetch-failed (fileId=${fileId}, size=${String(size)}, format=${format}, outcome=${outcome}): ${classifyMetaError(e).message}`,
      classifyMetaError(e).name,
    );
    // Range ignored AND the file is above the whole-file cap: the server/
    // proxy dropped the Range header, so a range fetch cannot work — but the
    // label stays "unsupported" while the result must NOT be pinned. The
    // refusal belongs to the SERVER config, not to this file: a proxy that
    // starts honoring Range again (or a smaller re-upload under the same
    // fileId) must be able to recover. A cooldown gives that recovery a later
    // attempt without re-hanging every re-mount in the meantime.
    if (isRangeIgnored(e) && size > FULL_GET_MAX_BYTES) {
      setNetworkCooldown(fileId, Date.now() + METADATA_NETWORK_COOLDOWN_MS);
      return placeholder;
    }
    // Phase A4 — cooldown policy:
    // - transient_failure (timeout/network/rate_limited): genuine transient
    //   problem → per-file cooldown so re-mounts do not re-hang the card.
    // - 401 auth blip: SHORT auth cooldown instead of a session-long pin — the
    //   SW's token was stale, the file itself is fetchable once it freshens.
    // - circuit_open: the app-wide breaker is the global gate; punishing this
    //   file with its own 60s cooldown is what turned two slow files into a
    //   whole-folder placeholder storm. Provisional, retry after recovery.
    // - cancelled: handled above (no cooldown).
    // - everything deterministic (unsupported/http_error/parse_error): pinned
    //   in the metadata cache — re-fetching can only fail again, and a
    //   network-retry loop would be pointless.
    const cooldownMs = cooldownMsFor(e);
    if (cooldownMs !== null) {
      setNetworkCooldown(fileId, Date.now() + cooldownMs);
    } else if (outcome !== "circuit_open") {
      // Deterministic failure (unsupported / http_error / parse_error): pin
      // the placeholder. `cancelled` already returned above, and a 401 never
      // reaches this branch (cooldownMsFor gives it the auth cooldown).
      setMetadataCache(fileId, placeholder);
    }
    return placeholder;
  }
}

export { getTrackMetadataImpl };

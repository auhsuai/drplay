import {
  BUDGET_CAP,
  DriveRangeTokenizer,
  RANGE_CHUNK,
  TAIL_BYTES,
  type RangeFetchPriority,
} from "../driveRangeTokenizer";
import {
  ID3V2_HEADER_LEN,
  readId3v2TagSize,
  scanTailForMoov,
} from "../audioFormat";
import { classifyMetaError } from "./cache";
import {
  COVER_SLACK_BYTES,
  HEAD_TAG_FETCH_BYTES,
  TAG_BUDGET_MAX,
} from "./constants";
import { logMetaWarn } from "./pipelineHelpers";

// FLAC metadata-block layout (xiph.org/flac/format.html): after the 4-byte
// 'fLaC' marker every block carries a 4-byte header — 1 flag/type byte (top
// bit = last-block flag, low 7 bits = type) + 24-bit big-endian length.
const FLAC_MARKER_LEN = 4;
const FLAC_BLOCK_HEADER_LEN = 4;
const FLAC_BLOCK_TYPE_MASK = 0x7f;
const FLAC_LAST_BLOCK_FLAG = 0x80;
const FLAC_BLOCK_TYPE_PICTURE = 6;

/**
 * Round `offset` UP to the next RANGE_CHUNK boundary (the tokenizer's aligned
 * chunk grid). The MP3 tag-remainder prefetch uses it so prefetchRange can seed
 * the chunk CONTAINING the last tag byte in full: prefetchRange only caches a
 * trailing chunk that it covers completely (or that ends at EOF), so a range
 * ending mid-chunk leaves that chunk uncached and the very next read — the
 * first MPEG frame right after the tag — re-fetches the whole 64KB.
 * Costs at most RANGE_CHUNK - 1 extra bytes.
 */
function alignUpToChunk(offset: number): number {
  return Math.ceil(offset / RANGE_CHUNK) * RANGE_CHUNK;
}

/**
 * End offset (exclusive) of the furthest PICTURE block whose header already
 * sits inside `head`, or 0 when no picture header is visible. Reads ONLY the
 * block headers from the already-fetched head — never the network — so a
 * picture spilling past the blind head still reveals its full extent through
 * its 24-bit length field. A header truncated by the head edge stops the walk
 * (the extent is unknowable without another fetch, and the chunked parse
 * below stays the fallback).
 */
function flacPictureEnd(head: Uint8Array): number {
  if (head.length < FLAC_MARKER_LEN + FLAC_BLOCK_HEADER_LEN) return 0;
  let pictureEnd = 0;
  let offset = FLAC_MARKER_LEN;
  while (offset + FLAC_BLOCK_HEADER_LEN <= head.length) {
    const flagType = head[offset] ?? 0;
    const type = flagType & FLAC_BLOCK_TYPE_MASK;
    const last = (flagType & FLAC_LAST_BLOCK_FLAG) !== 0;
    const len =
      ((head[offset + 1] ?? 0) << 16) |
      ((head[offset + 2] ?? 0) << 8) |
      (head[offset + 3] ?? 0);
    const blockEnd = offset + FLAC_BLOCK_HEADER_LEN + len;
    if (type === FLAC_BLOCK_TYPE_PICTURE && blockEnd > pictureEnd) {
      pictureEnd = blockEnd;
    }
    // A last-marked block ends the chain; a block running past the head edge
    // hides every later header (including any further PICTURE), so stop.
    if (last || blockEnd > head.length) break;
    offset = blockEnd;
  }
  return pictureEnd;
}

async function prepareMp3Tokenizer(
  tokenizer: DriveRangeTokenizer,
  fileId: string,
  size: number,
  head: Uint8Array,
  parseSize: number,
  signal?: AbortSignal,
  authRefresh?: () => Promise<boolean>,
  priority?: RangeFetchPriority,
): Promise<DriveRangeTokenizer> {
  // ID3v2 tags are read WHOLE by music-metadata (one readToken of the tag
  // body) — an unusually large tag (e.g. a 25MB cover) blows the default
  // 20MB fetch budget and nukes the whole entry. Raise the budget for the
  // tag region (capped at TAG_BUDGET_MAX); rare files only. The new
  // tokenizer starts with an EMPTY chunk cache, so prefetchHead below
  // restores the head in ONE request (was: ~24 chunked re-reads).
  // Large files keep the CLAMPED size here: a tag bigger than HEAD_BYTES
  // fails its parse (placeholder) instead of ever opening a full-size
  // tokenizer (too rare to spend a tail-capable fetch on).
  const tagSize = readId3v2TagSize(head);
  // COVER_SLACK_BYTES only widens the BUDGET threshold below — the prefetch
  // range itself stops at the real tag end (see the prefetch block). The slack
  // covers 64KB chunk alignment + frame overhead around the tag body.
  const tagBudgetNeeded = tagSize + ID3V2_HEADER_LEN + COVER_SLACK_BYTES;
  if (tagSize > 0 && tagBudgetNeeded > BUDGET_CAP) {
    // C13: this tokenizer is the SECOND one of the same metadata op, so it
    // inherits the bytes the head tokenizer already spent (~1.5MB head fetch).
    // The budget covers that inherited prefix plus the local allowance (the
    // tag region + slack, plus the head re-fetch prefetchHead below repeats),
    // capped at TAG_BUDGET_MAX — so ONE op never spends more than the cap
    // (without the inheritance a 20MB tag could follow a 20MB aborted parse).
    const inheritedBytes = tokenizer.loadedBytesCount;
    tokenizer = new DriveRangeTokenizer(fileId, parseSize, {
      budgetBytes: Math.min(tagBudgetNeeded + inheritedBytes, TAG_BUDGET_MAX),
      budgetUsedBytes: inheritedBytes,
      ...(signal ? { abortSignal: signal } : {}),
      // Slice A1: the replacement tokenizer must keep the 401 auth-recovery
      // hook — a tag-body read is as likely to meet a stale SW token as the
      // head read that created this tokenizer.
      ...(authRefresh ? { authRefresh } : {}),
      // B5: the replacement tokenizer of the SAME op inherits its queue
      // priority — dropping it here would demote a playback read mid-op.
      ...(priority !== undefined ? { priority } : {}),
    });
    // Re-seed the head chunk cache the fresh tokenizer lost: the parser
    // would otherwise re-read [0, HEAD_TAG_FETCH_BYTES) as ~24 separate
    // 64KB chunk requests. The budget accounting is identical to those
    // chunked reads (cache hits cost nothing, so each byte is charged
    // once). Best-effort: on failure the parse re-reads the region
    // chunked exactly as before.
    try {
      await tokenizer.prefetchHead(Math.min(HEAD_TAG_FETCH_BYTES, parseSize));
    } catch (e: unknown) {
      void logMetaWarn(
        `tag-head-reseed-failed (fileId=${fileId}, size=${String(size)}): ${classifyMetaError(e).message}`,
      );
    }
  }
  // Metadata-load latency: a tag extending past the blind head fetch was
  // read chunk-by-chunk (64KB per request) — a 600KB tag alone cost ~9
  // range requests, a 25MB tag ~400, all queued behind the app-wide
  // CONCURRENCY-3 semaphore. Prefetch ONLY the part past the blind head:
  // HEAD_TAG_FETCH_BYTES is 64KB-aligned, so the range starts exactly at
  // the boundary and no byte is re-fetched on the default tokenizer (the
  // raised-budget branch above restores the head cache via prefetchHead).
  // The range ends at the tag end ROUNDED UP to the next 64KB chunk boundary
  // (C12 + S5 follow-up):
  //  (a) it still does NOT use COVER_SLACK_BYTES — the 1MB slack is only the
  //      BUDGET threshold above, so a tag that fits the blind head no longer
  //      pays a whole slack range request;
  //  (b) rounding UP (instead of stopping exactly at tagEnd) is what lets
  //      prefetchRange seed the chunk CONTAINING the last tag byte in full: it
  //      only caches a trailing chunk it covers completely (or that ends at
  //      EOF), so an exact tagEnd would leave that chunk uncached and the next
  //      read — the first MPEG frame right after the tag — would re-fetch the
  //      whole 64KB chunk (measured: 1.9MB tag cost 5 requests instead of 3);
  //  (c) the cost is at most RANGE_CHUNK - 1 extra bytes (< 63KB), and the
  //      clamp below keeps a range that rounds past EOF ending at parseSize
  //      (so the last chunk ends at EOF and stays cacheable too).
  // Best-effort: on budget or network failure the prefetch is skipped and
  // the parse re-reads the region chunked exactly as before (the
  // raised-budget retry / skipCovers fallbacks are untouched); a region
  // exceeding the 128-chunk LRU is a silent no-op in prefetchRange, so the
  // parse reads it chunked — never a new failure mode. For LARGE files
  // parseSize is clamped to HEAD_BYTES, so prefetchEnd <
  // HEAD_TAG_FETCH_BYTES → this never fires (byte pattern identical to
  // the pre-slice clamp; a tag that cannot fit the clamped head keeps
  // failing its parse into the placeholder — behavior unchanged).
  if (tagSize > 0) {
    const tagEnd = tagSize + ID3V2_HEADER_LEN;
    const prefetchEnd = Math.min(alignUpToChunk(tagEnd), parseSize);
    if (prefetchEnd > HEAD_TAG_FETCH_BYTES) {
      try {
        await tokenizer.prefetchRange(HEAD_TAG_FETCH_BYTES, prefetchEnd);
      } catch (e: unknown) {
        void logMetaWarn(
          `tag-prefetch-failed (fileId=${fileId}, size=${String(size)}): ${classifyMetaError(e).message}`,
        );
      }
    }
  }
  return tokenizer;
}

async function prefetchFlacPictureRemainder(
  tokenizer: DriveRangeTokenizer,
  fileId: string,
  size: number,
  head: Uint8Array,
  parseSize: number,
): Promise<void> {
  // A FLAC cover lives in a PICTURE block AFTER the vorbis comments, so a
  // ~2MB cover spills past the 1.5MB blind head and its remainder was read
  // chunk-by-chunk (64KB per request, ~8 requests queued behind the
  // app-wide CONCURRENCY-3 semaphore). The PICTURE header (with its
  // 24-bit length) sits at a tiny offset inside the head, so the spill
  // extent is known WITHOUT another fetch — prefetch ONLY the part past
  // the blind head (which already cached [0, HEAD_TAG_FETCH_BYTES)), the
  // exact mirror of the MP3 tag-remainder prefetch above. Best-effort: on
  // budget or network failure the parse re-reads the region chunked
  // exactly as before. Clamped to parseSize so large files (whose head is
  // only HEAD_BYTES) never fire this; the per-file budget itself is
  // enforced by prefetchRange's assertBudget (a BudgetExceededError lands
  // in the same warn-and-continue path, keeping the cover-degraded-budget
  // retry for 2x12MB FLACs intact).
  const pictureEnd = Math.min(flacPictureEnd(head), parseSize);
  if (pictureEnd > HEAD_TAG_FETCH_BYTES) {
    try {
      await tokenizer.prefetchRange(HEAD_TAG_FETCH_BYTES, pictureEnd);
    } catch (e: unknown) {
      void logMetaWarn(
        `picture-prefetch-failed (fileId=${fileId}, size=${String(size)}): ${classifyMetaError(e).message}`,
      );
    }
  }
}

/**
 * Warm the tail region of a non-faststart m4a BEFORE the parser runs.
 *
 * Why (Phase B2): music-metadata's ParserFactory calls scanAppendingHeaders
 * for every random-access tokenizer, which reads ~3 bytes at `size-128` (and
 * 32 bytes near EOF for APEv2) BEFORE parsing. That probe is the extra ~64 KiB
 * tail chunk request. Prefetching the whole 1 MiB tail first makes both the
 * probe and the later moov scan cache hits, so the round trip is not repeated.
 * Best-effort: any failure is logged and the parse proceeds exactly as before
 * (the probe then fetches its chunk on demand).
 *
 * Deliberately does NOT scan — the authoritative moov scan still runs after
 * the parse (prefetchAndScanM4aTail), so streamUnplayable semantics are
 * unchanged.
 */
async function prefetchM4aTailRange(
  tokenizer: DriveRangeTokenizer,
  fileId: string,
  size: number,
): Promise<void> {
  try {
    const tailStart = Math.max(0, size - TAIL_BYTES);
    await tokenizer.prefetchRange(tailStart, size);
  } catch (e: unknown) {
    void logMetaWarn(
      `m4a-tail-prewarm-failed (fileId=${fileId}, size=${String(size)}): ${classifyMetaError(e).message}`,
    );
  }
}

async function prefetchAndScanM4aTail(
  tokenizer: DriveRangeTokenizer,
  fileId: string,
  size: number,
): Promise<void> {
  try {
    const tailStart = Math.max(0, size - TAIL_BYTES);
    try {
      // Fully-cached fast path: when prefetchM4aTailRange already warmed the
      // tail this is a cache read, not a second request.
      await tokenizer.prefetchRange(tailStart, size);
    } catch (e: unknown) {
      // Best-effort optimization only: a failed prefetch must not
      // change the tail scan — readRange below re-reads the region
      // chunked, exactly as before (same scan outcome, more requests).
      void logMetaWarn(
        `m4a-tail-prefetch-failed (fileId=${fileId}, size=${String(size)}): ${classifyMetaError(e).message}`,
      );
    }
    const tail = await tokenizer.readRange(tailStart, size);
    if (scanTailForMoov(tail, size) === null) {
      await logMetaWarn(
        `m4a-tail-scan: no moov header within the last ${String(TAIL_BYTES)} bytes (fileId=${fileId}, size=${String(size)})`,
      );
    }
  } catch (e: unknown) {
    await logMetaWarn(
      `m4a-tail-scan-failed (fileId=${fileId}): ${classifyMetaError(e).message}`,
    );
  }
}

export {
  prepareMp3Tokenizer,
  prefetchFlacPictureRemainder,
  prefetchM4aTailRange,
  prefetchAndScanM4aTail,
};

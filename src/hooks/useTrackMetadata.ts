import { useCallback, useEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import { isAbortError } from "./player/utils";
import { AudioController } from "../lib/AudioController";
import {
  METADATA_DEFER_FALLBACK_MS,
  deferMetadataFetch,
} from "./player/metadataDefer";
import { getTrackMetadata } from "../utils/metadata";
import { identityFromFile } from "../utils/metadata/identity";
import { subscribeMetadataFetchEnabled } from "../utils/metadata/settings";
import {
  hasCachedRow,
  metadataCache,
  rehydrateFullPictureFromIdb,
} from "../utils/metadata/cache";
import type { CachedMetadata, MetadataFetchPriority } from "../utils/metadata";
import { METADATA_NETWORK_COOLDOWN_MS } from "../utils/metadata/constants";
import { buildCoverBlobUrl, revokeCoverBlobUrl } from "../utils/coverStore";

// Single source of truth for the metadata-fetch debounce window shared by the
// card-style consumers (SongCard / PremiumCard): fetch only if the consumer
// stays mounted for the window — avoids IPC/range-fetch spam when a large
// grid mounts many cards at once.
export const TRACK_METADATA_DEBOUNCE_MS = 150;

// Retry without a remount (Phase A6): when a fetch resolves to a RETRYABLE
// provisional placeholder (transient network failure / app-wide circuit-open
// rejection) the hook re-fires once the cooldown window has elapsed. The
// budget is bounded per mount so a broken Drive can never spin a fetch loop;
// a consumer can always retry manually via the returned `retry()`.
export const METADATA_AUTO_RETRY_DELAY_MS =
  METADATA_NETWORK_COOLDOWN_MS + 1_000;
export const METADATA_MAX_AUTO_RETRIES = 2;

export type CoverVariant = "thumb" | "full";

export interface CoverSelection {
  bytes: Uint8Array;
  format: string | undefined;
}

/**
 * Picks the cover bytes + matching MIME for the surface: list rows render a
 * ≤48px tile (thumb), large surfaces (NowPlaying / PremiumCard) need the full
 * resolution. Each variant falls back to the other when its own bytes are
 * missing, and the MIME always follows the bytes actually chosen.
 */
export function selectCoverVariant(
  metadata: Pick<
    CachedMetadata,
    "pictureData" | "pictureDataFull" | "pictureFormat" | "pictureFullFormat"
  >,
  variant: CoverVariant,
): CoverSelection | null {
  const fullFormat = metadata.pictureFullFormat ?? metadata.pictureFormat;
  if (variant === "thumb") {
    if (metadata.pictureData) {
      return { bytes: metadata.pictureData, format: metadata.pictureFormat };
    }
    if (metadata.pictureDataFull) {
      return { bytes: metadata.pictureDataFull, format: fullFormat };
    }
    return null;
  }
  if (metadata.pictureDataFull) {
    return { bytes: metadata.pictureDataFull, format: fullFormat };
  }
  if (metadata.pictureData) {
    return { bytes: metadata.pictureData, format: metadata.pictureFormat };
  }
  return null;
}

function isBrowserOffline(): boolean {
  const onLine: boolean | undefined =
    typeof navigator === "undefined" ? undefined : navigator.onLine;
  return onLine === false;
}

export interface TrackMetadataOptions {
  fileId: string | null | undefined;
  // Explicit | undefined so consumers can pass through optional fields
  // (exactOptionalPropertyTypes forbids writing undefined into an optional
  // property that does not declare it).
  token?: string | null | undefined;
  size?: number | undefined;
  md5Checksum?: string | undefined;
  modifiedTime?: string | undefined;
  originalName?: string | undefined;
  /** Guard flag: when false the effect does nothing (consumer-side guard, e.g. isFolder / missing token). */
  enabled?: boolean;
  /** Debounce window in ms; 0 (default) fetches immediately. */
  debounceMs?: number;
  /**
   * Defer the fetch out of the player's first-byte window (default false).
   *
   * The Drive metadata head read is a ~1.5MB range fetch that competes with
   * mpv's own first stream request for the same file. The two PLAYER surfaces
   * (PlayerBar/TrackInfo, NowPlaying) therefore pass true: while deferred the
   * fetch runs on the engine's `first-audio` proof, or after
   * METADATA_DEFER_FALLBACK_MS when that signal never arrives.
   *
   * Default false on purpose: a card grid / rail is not on the playback path,
   * so it has no first-byte window to protect and must not wait on the engine.
   *
   * Only NETWORK-bound fetches are deferred even when true: a mem-cache hit is
   * served immediately, so re-opening an already-heard track still paints its
   * cover at once.
   */
  deferUntilPlayback?: boolean;
  /**
   * Queue priority of this consumer's range ops (B5, default "viewport").
   * The PLAYER surfaces pass "playback" so the track being played is read
   * before any visible card when the app-wide fetch queue is saturated;
   * background revalidation is dispatched last.
   */
  priority?: MetadataFetchPriority;
  /** Extra dependency: re-fetch when it changes (consumer-specific values the fetch args cannot express). */
  refreshKey?: unknown;
  /**
   * Which cover variant this surface renders (default "full").
   * "thumb" (list rows / player bar / queue): prefer pictureData, fall back to
   * pictureDataFull. "full" (NowPlaying / PremiumCard): prefer pictureDataFull,
   * rehydrate it from IDB after an LRU eviction, and force one refetch when
   * only the thumb is cached; fall back to the thumb when that fails.
   */
  coverVariant?: CoverVariant;
  /** The <img> the cover renders into; its src is cleared on cleanup. Captured at setup so the cleanup never reads the (possibly stale) ref (react-hooks/exhaustive-deps ref-cleanup rule). */
  imgRef?: RefObject<HTMLImageElement | null>;
  /**
   * Called after a resolved fetch (post-abort-check) with the resolved
   * metadata, the cover blob URL (null when the track has no picture) and
   * the abort signal — consumers that keep awaiting beyond the hook (e.g.
   * NowPlaying's palette decode) read signal.aborted to drop stale work.
   */
  onMetadata: (
    metadata: CachedMetadata,
    coverUrl: string | null,
    signal: AbortSignal,
  ) => void;
  /** Called with a non-abort fetch failure (aborts stay silent). */
  onError: (error: unknown) => void;
  /** Extra cleanup work for consumer state the hook cannot reach (e.g. NowPlaying's palette reset). Runs on every cleanup. */
  onCleanup?: () => void;
}

/**
 * Shared track-metadata fetch lifecycle: AbortController + optional debounce
 * + cover blob URL + abort-silent error handling + cleanup (abort, timer,
 * img src). Extracted from the 4 consumers that each duplicated this machinery
 * (useSongCardMetadata, PremiumCard, TrackInfo, useNowPlayingMetadata).
 *
 * Since TASK-3 the fetch is additionally gated on "playback is confirmed"
 * (see `deferUntilPlayback`): the 1.5MB head read must not compete with the
 * player's first stream request. A cache hit bypasses the gate entirely.
 */
export function useTrackMetadata({
  fileId,
  token,
  size,
  md5Checksum,
  modifiedTime,
  originalName,
  enabled = true,
  debounceMs = 0,
  deferUntilPlayback = false,
  priority = "viewport",
  refreshKey,
  coverVariant = "full",
  imgRef,
  onMetadata,
  onError,
  onCleanup,
}: TrackMetadataOptions): {
  coverUrl: string | null;
  setCoverUrl: (url: string | null) => void;
  /**
   * Manual re-fetch for the SAME mount (no remount). It ALWAYS goes to the
   * network: the run it triggers bypasses the memory cache, the persisted row
   * and the per-file failure cooldown (A3). Consumers must therefore call it
   * only from an explicit "Refresh metadata" affordance — never from an
   * automatic path (an auto-retry keeps the cache/cooldown rules).
   */
  retry: () => void;
} {
  const [coverUrl, setCoverUrlState] = useState<string | null>(null);
  // Manual/automatic retry tick: part of the effect deps, so bumping it
  // re-runs the fetch lifecycle without remounting the consumer.
  const [attempt, setAttempt] = useState(0);
  // A3: set ONLY by the manual retry() below, consumed by the next effect run.
  // Without it a retry re-entered the same cache-first pipeline and could only
  // re-serve the placeholder the user is trying to refresh.
  const forceNetworkRef = useRef(false);
  const retry = useCallback(() => {
    // Read (and cleared) by the effect run this bump triggers.
    forceNetworkRef.current = true;
    setAttempt((n) => n + 1);
  }, []);
  // Auto-retry budget, scoped per fileId: a new file starts fresh, and the
  // effect cleanup clears the pending timer so an unmounted card never fires.
  const autoRetriesRef = useRef(0);
  const autoRetryFileRef = useRef<string | null | undefined>(undefined);
  // One-shot guard for the full-cover forced refetch, scoped per fileId and
  // reset when fileId changes (a new file gets its own single attempt).
  const coverRefetchRef = useRef<{
    fileId: string | null;
    attempted: boolean;
  }>({ fileId: null, attempted: false });
  // Blob URL last created by THIS hook with buildCoverBlobUrl (null while the
  // cover is a drplay:// GET URL, no cover, or already released). Tracked
  // across effect runs so the hook revokes exactly the URL it owns — never a
  // consumer-owned URL — and only after the URL stopped being displayed.
  const hookBlobUrlRef = useRef<string | null>(null);
  // Consumer-facing clear (e.g. <img> error): the hook-created URL is no
  // longer referenced by state, so release its bytes. Non-null URLs are set
  // as-is (consumers only ever clear; ownership of their URLs stays theirs).
  const setCoverUrl = useCallback((url: string | null) => {
    if (url === null && hookBlobUrlRef.current !== null) {
      revokeCoverBlobUrl(hookBlobUrlRef.current);
      hookBlobUrlRef.current = null;
    }
    setCoverUrlState(url);
  }, []);

  useEffect(() => {
    // A3: consume the retry flag at the very TOP (before the enabled/fileId
    // guard) so exactly ONE effect run is a force read — a retry() issued while
    // the consumer is disabled must not leak into a later, unrelated run.
    const forceNetwork = forceNetworkRef.current;
    forceNetworkRef.current = false;

    if (!enabled || !fileId) return;

    // A new file gets a fresh auto-retry budget and full-cover refetch guard.
    if (autoRetryFileRef.current !== fileId) {
      autoRetryFileRef.current = fileId;
      autoRetriesRef.current = 0;
    }
    if (coverRefetchRef.current.fileId !== fileId) {
      coverRefetchRef.current = { fileId, attempted: false };
    }

    const controller = new AbortController();
    let isMounted = true;
    // Function (not inline checks) so TypeScript does not narrow the mutable
    // flags across awaits and flag the second post-await guard as redundant.
    const isStaleRun = (): boolean => !isMounted || controller.signal.aborted;
    let autoRetryTimerId: ReturnType<typeof setTimeout> | undefined;

    // Transient/circuit placeholders are PROVISIONAL: the metadata layer never
    // pins them, so a re-fetch after the cooldown can succeed WITHOUT a
    // remount. The budget is bounded per mount so a broken Drive cannot spin
    // a fetch loop; "unsupported"/"no_metadata" are final and never retried.
    function scheduleAutoRetryIfProvisional(metadata: CachedMetadata): void {
      if (
        metadata.outcome !== "transient_failure" &&
        metadata.outcome !== "circuit_open"
      ) {
        return;
      }
      if (autoRetriesRef.current >= METADATA_MAX_AUTO_RETRIES) return;
      autoRetriesRef.current += 1;
      autoRetryTimerId = setTimeout(() => {
        if (!isMounted || controller.signal.aborted) return;
        // Bumps the effect's attempt dep: one clean re-run (new controller,
        // full cleanup semantics) rather than a second in-place fetch.
        setAttempt((n) => n + 1);
      }, METADATA_AUTO_RETRY_DELAY_MS);
    }

    const fetchMetadata = async () => {
      try {
        const hasIdentity =
          md5Checksum !== undefined || modifiedTime !== undefined;
        const metadata = hasIdentity
          ? await getTrackMetadata(
              fileId,
              token ?? undefined,
              size,
              originalName,
              controller.signal,
              forceNetwork,
              priority,
              identityFromFile({ size, md5Checksum, modifiedTime }),
            )
          : await getTrackMetadata(
              fileId,
              token ?? undefined,
              size,
              originalName,
              controller.signal,
              forceNetwork,
              priority,
            );
        if (isStaleRun()) return;
        // Full-display surfaces must not silently degrade to the 256px thumb
        // when the full bytes were evicted from the memory LRU or never
        // persisted (oversized). Rehydrate from IDB first; if the persisted row
        // has no full either, force ONE network refetch for this (fileId,
        // mount) and wait for it instead of painting the thumb twice.
        let resolvedMetadata = metadata;
        if (
          coverVariant === "full" &&
          resolvedMetadata.pictureDataFull === null &&
          resolvedMetadata.pictureData !== null
        ) {
          const rehydratedFull = await rehydrateFullPictureFromIdb(
            fileId,
            identityFromFile({ size, md5Checksum, modifiedTime }),
          );
          if (isStaleRun()) return;
          if (rehydratedFull !== null) {
            resolvedMetadata = {
              ...resolvedMetadata,
              pictureDataFull: rehydratedFull,
            };
          } else if (
            !coverRefetchRef.current.attempted &&
            !isBrowserOffline()
          ) {
            coverRefetchRef.current.attempted = true;
            forceNetworkRef.current = true;
            setAttempt((n) => n + 1);
            return;
          }
        }
        // Fix G: the cover renders straight from a blob URL built with the
        // variant's picture bytes; a missing picture keeps the consumer's icon.
        // There is no disk-only variant (D20): a cover either rides the parsed
        // bytes or does not exist, so no bytes means no URL.
        const cover = selectCoverVariant(resolvedMetadata, coverVariant);
        let nextCoverUrl: string | null;
        let nextHookBlobUrl: string | null = null;
        if (cover) {
          nextCoverUrl = buildCoverBlobUrl(cover.bytes, cover.format);
          nextHookBlobUrl = nextCoverUrl;
        } else {
          nextCoverUrl = null;
        }
        // Release the previous hook-owned blob only AFTER the state swap to
        // the new URL: several consumers (the <img>, NowPlaying's palette
        // decode) may still hold the displayed URL, so it must not be cut
        // while it is the one on screen.
        const previousHookBlobUrl = hookBlobUrlRef.current;
        hookBlobUrlRef.current = nextHookBlobUrl;
        setCoverUrlState(nextCoverUrl);
        if (
          previousHookBlobUrl !== null &&
          previousHookBlobUrl !== nextCoverUrl
        ) {
          revokeCoverBlobUrl(previousHookBlobUrl);
        }
        onMetadata(resolvedMetadata, nextCoverUrl, controller.signal);
        scheduleAutoRetryIfProvisional(resolvedMetadata);
      } catch (error) {
        // Deliberate cleanup abort (or an AbortError from the fetch layer) is
        // not an error (MDN AbortController) — stay silent.
        if (controller.signal.aborted || isAbortError(error)) return;
        onError(error);
      }
    };

    let timerId: ReturnType<typeof setTimeout> | undefined;
    let deferCleanup: (() => void) | undefined;
    // True once the defer's onFire ran (first-audio or the fallback): the async
    // IDB probe must not schedule a SECOND fetch on top of it.
    let deferFired = false;
    // C17: invalidates an IDB probe that is still in flight when this effect is
    // torn down (unmount / track change / retry). Only the probe path sets it.
    let cancelPendingProbe: (() => void) | undefined;

    // One "fetch now" exit shared by every non-deferred branch: the debounce
    // window (and its 0-ms shortcut) is identical for all of them.
    const scheduleFetch = (): void => {
      if (debounceMs > 0) {
        timerId = setTimeout(() => {
          void fetchMetadata();
        }, debounceMs);
      } else {
        void fetchMetadata();
      }
    };

    // TASK-3 deferral: the fetch below would issue a ~1.5MB Drive head range
    // read, which used to compete with mpv's own first stream request for the
    // same file right when its cache was empty. Wait for the engine's proof
    // that audio flows (or the shared fallback window) instead. The defer is
    // bound to THIS effect's controller, so a track change/retry/unmount
    // aborts it (drop) and the superseded file never fetches.
    // getInstance() is resolved here, not at hook entry: a disabled or
    // cache-served consumer never touches the engine.
    const startDefer = (): void => {
      deferCleanup = deferMetadataFetch(
        AudioController.getInstance(),
        controller.signal,
        {
          trackId: fileId,
          fallbackMs: METADATA_DEFER_FALLBACK_MS,
          onFire: () => {
            // Recorded BEFORE fetching: the IDB probe may settle later and must
            // see that the gate already opened.
            deferFired = true;
            scheduleFetch();
          },
          // Why: a failed playback must not spend Drive quota on display-only
          // metadata for a dead track. Track change and unmount arrive here too,
          // through the controller abort in this effect's cleanup.
          onDrop: () => {},
        },
      );
    };

    if (!deferUntilPlayback) {
      scheduleFetch();
    } else if (metadataCache.has(fileId)) {
      // TASK-3: a MEM-CACHE hit is not a network request (getTrackMetadata
      // serves it before any range fetch), so it must NOT wait for audio —
      // re-opening an already-heard track has to paint its cover at once.
      scheduleFetch();
    } else {
      // C17: a mem MISS does not mean "no metadata yet". After a restart the
      // parsed row lives in IDB only, and waiting for first-audio (or the 9s
      // fallback) repaints a cover/title that is already on disk.
      //
      // WHY the defer is installed FIRST and SYNCHRONOUSLY: the engine's
      // `first-audio` for this track can arrive in the very next tick — the
      // player is already running when this surface mounts, and PlayerBar /
      // NowPlaying mount AFTER the play intent commits. Respecting an async IDB
      // probe before subscribing made that window a dead zone: the event fired
      // with no listener, so the fetch then waited for the 9s fallback and a
      // cover/title that was available at once never painted. The probe is now
      // only an OPTIMIZATION — an IDB hit beats the wait by tearing the defer
      // down and fetching immediately.
      let probeSettled = false;
      cancelPendingProbe = () => {
        probeSettled = true;
      };
      startDefer();
      void hasCachedRow(fileId).then(
        (hasRow) => {
          // Cleanup already ran while the probe was in flight: this effect is
          // gone (unmount) or superseded (track change / retry), so neither a
          // fetch nor a defer teardown may happen from the late answer.
          if (probeSettled || !isMounted || controller.signal.aborted) return;
          // No persisted row: the defer already installed above IS the right
          // gate. Defer already fired: its fetch is running (or debouncing), so
          // a second one would double the range reads.
          if (!hasRow || deferFired) return;
          // IDB HIT: the parsed row is on disk, so waiting for audio would only
          // delay a repaint. Drop the defer and fetch now — the consumer's
          // debounce window still applies (scheduleFetch owns it).
          deferCleanup?.();
          deferCleanup = undefined;
          scheduleFetch();
        },
        () => {
          // hasCachedRow already degrades to `false` on its own DB failure, so a
          // rejection here is unexpected. Keep the defer: it still fires on
          // first-audio or the fallback, i.e. the consumer never ends up with no
          // fetch at all.
        },
      );
    }

    return () => {
      isMounted = false;
      // Must run BEFORE anything the late probe could start: it flips the flag
      // the probe callback checks, so a promise resolving after unmount cannot
      // fetch or attach engine listeners.
      cancelPendingProbe?.();
      deferCleanup?.();
      if (timerId !== undefined) clearTimeout(timerId);
      if (autoRetryTimerId !== undefined) clearTimeout(autoRetryTimerId);
      controller.abort();
      // Read the ref at CLEANUP time, not at setup: a consumer only renders
      // its <img> once a cover URL exists, so the node is almost always null
      // when this effect runs. The ref itself is stable per card (it is a dep
      // of this effect), so reading it here cannot pick up another card's img.
      // eslint-disable-next-line react-hooks/exhaustive-deps -- the ref MUST be read here: the <img> mounts after this effect runs, so a setup-time copy is always null (D21)
      const img = imgRef?.current;
      if (img) img.src = "";
      // The <img> no longer references the cover: release the hook-owned blob
      // URL (an already-decoded bitmap stays painted after revocation).
      if (hookBlobUrlRef.current !== null) {
        revokeCoverBlobUrl(hookBlobUrlRef.current);
        hookBlobUrlRef.current = null;
      }
      onCleanup?.();
    };
  }, [
    enabled,
    fileId,
    token,
    size,
    md5Checksum,
    modifiedTime,
    originalName,
    debounceMs,
    deferUntilPlayback,
    priority,
    refreshKey,
    coverVariant,
    attempt,
    imgRef,
    onMetadata,
    onError,
    onCleanup,
  ]);

  // C18: the metadata-fetch toggle lives in localStorage and is read at fetch
  // time, so a change made in ANOTHER window must re-run this lifecycle to take
  // effect. The `storage` event is that cross-window signal (it never fires in
  // the window that wrote the value).
  //
  // The bump is a NORMAL run, not a forced one: the pipeline decides with the
  // fresh value (OFF -> "disabled" placeholder, no network; ON -> real fetch),
  // keeping the cache/cooldown rules. Kept OUT of the fetch effect on purpose —
  // subscribing there would rebind the listener on every attempt.
  useEffect(
    () =>
      subscribeMetadataFetchEnabled(() => {
        setAttempt((n) => n + 1);
      }),
    [],
  );

  return { coverUrl, setCoverUrl, retry };
}

/**
 * The state machine behind the Settings "folder chapter scan" row.
 *
 * ## Why a hook and not state inside the section
 *
 * The scan has three things a component must NOT own directly: an
 * `AbortController` (it has to be aborted on unmount, not on the next render), a
 * token fetch (it is async and can fail), and a progress counter (it updates once
 * per file). Keeping them in one hook means the section stays a render function,
 * and the whole lifecycle can be tested without rendering the panel.
 *
 * ## Why nothing here runs on mount
 *
 * The scan is expensive in the only currency that matters (Drive quota), so it
 * is USER-TRIGGERED, always: this hook exposes `start()` and never calls it. The
 * one thing it does on mount is abort whatever a previous unmount left behind.
 *
 * ## Why cancellation is not optional
 *
 * The scan can run for minutes on a large folder, and a user closing Settings
 * expects it to stop. `AbortController` is created per run, aborted by
 * `cancel()` and by unmount, and a run that was superseded can never write its
 * result over a newer one (the generation counter below).
 */

import { useCallback, useEffect, useRef, useState } from "react";
import i18next from "i18next";
import { captureError } from "../../utils/errorLog";
import { getActiveAccountId } from "../../utils/activeAccount";
import { isTelegramAccountId } from "../../utils/accountIds";
import { DEFAULT_USER_EMAIL } from "../../utils/storageKeys";
import { getValidToken } from "../../utils/tokenRefresh";
import { scanFolderChapters } from "../../utils/chapters/folderScan";
import type {
  FolderScanProgress,
  FolderScanSummary,
} from "../../utils/chapters/folderScan";

const SOURCE = "Settings/folderScan";

export type ChapterScanState =
  | { status: "idle" }
  | { status: "scanning"; progress: FolderScanProgress }
  | { status: "done"; summary: FolderScanSummary }
  | { status: "failed"; reason: "no-account" | "no-token" | "unknown" };

export interface ChapterFolderScan {
  state: ChapterScanState;
  /** Start a scan of `folderId`. Ignored while one is already running. */
  start: (folderId: string) => void;
  /** Abort the running scan (a no-op when idle). */
  cancel: () => void;
}

/**
 * The clock the scan stamps its cache rows with.
 *
 * `Date.now()` here rather than inside `folderScan` on purpose: that module takes
 * `cachedAt` as an input so it stays deterministic in tests, and the ONE reader
 * of the real clock is the surface that actually stores the answer.
 */
function now(): number {
  return Date.now();
}

export function useChapterFolderScan(): ChapterFolderScan {
  const [state, setState] = useState<ChapterScanState>({ status: "idle" });

  // Per-run cancellation. Kept in a ref so `start()`/`cancel()` never need the
  // controller in their dependency list (a new identity per render would make
  // both callbacks change on every keystroke elsewhere in Settings).
  const controllerRef = useRef<AbortController | null>(null);
  // Generation guard: a run that was superseded must not publish its result. An
  // AbortSignal alone is not enough, because a read already in flight can settle
  // successfully after the abort — that result belongs to the OLD run.
  const generationRef = useRef(0);
  // Sync busy-guard: two clicks in the same tick both read `state` as stale, so
  // only a ref stops a second scan (same pattern as `useMenuAddToQueue`).
  const isRunningRef = useRef(false);

  // Unmount = leave the panel, which is exactly the "cancelled" case. The ref
  // keeps the LAST controller reachable for cleanup without re-subscribing.
  useEffect(() => {
    return () => {
      controllerRef.current?.abort();
      controllerRef.current = null;
      isRunningRef.current = false;
    };
  }, []);

  const cancel = useCallback(() => {
    controllerRef.current?.abort();
    controllerRef.current = null;
    isRunningRef.current = false;
    setState({ status: "idle" });
  }, []);

  const start = useCallback((folderId: string) => {
    if (isRunningRef.current) return;
    isRunningRef.current = true;

    generationRef.current += 1;
    const generation = generationRef.current;
    const controller = new AbortController();
    controllerRef.current = controller;

    setState({ status: "scanning", progress: { done: 0, total: 0 } });

    void (async () => {
      try {
        // The scan lists Drive, so it needs a live token. `getValidToken`
        // refreshes when stale and returns null when the session is gone —
        // both are reported, because a button that silently does nothing is
        // worse than one that says why.
        const token = await getValidToken(false, controller.signal);
        if (generation !== generationRef.current) return;
        if (!token) {
          setState({ status: "failed", reason: "no-token" });
          return;
        }
        const accountId = getActiveAccountId();
        if (
          accountId === DEFAULT_USER_EMAIL ||
          isTelegramAccountId(accountId)
        ) {
          // The scan refuses this account itself (see `resolveRealUserEmail`),
          // so reporting it here names the real cause instead of a generic
          // "nothing scanned".
          setState({ status: "failed", reason: "no-account" });
          return;
        }

        const summary = await scanFolderChapters({
          token,
          folderId,
          // The UI language decides which title variant the classifier reads,
          // so it is read at SCAN TIME (not captured at mount) from the
          // i18next singleton: switching language and pressing Scan must use
          // the language the user is now reading.
          locale: i18next.language,
          cachedAt: now(),
          signal: controller.signal,
          onProgress: (progress) => {
            if (generation !== generationRef.current) return;
            // A cancelled pass also reports progress on the way out; showing
            // "scanning" for it would be a lie, so only the live run paints.
            if (controller.signal.aborted) return;
            setState({ status: "scanning", progress });
          },
        });

        if (generation !== generationRef.current) return;
        // A cancelled SUMMARY still describes what was written, and the rows
        // it kept are valid, so it is shown rather than thrown away: the user
        // asked to stop, not to forget.
        setState({ status: "done", summary });
      } catch (err: unknown) {
        if (generation !== generationRef.current) return;
        // `scanFolderChapters` never rejects by contract; this is the guard
        // for an unexpected throw (a bad token refresh, a storage crash).
        void captureError({
          level: "warn",
          source: SOURCE,
          message: `scan-failed: ${err instanceof Error ? err.message : String(err)}`,
        });
        setState({ status: "failed", reason: "unknown" });
      } finally {
        if (generation === generationRef.current) {
          controllerRef.current = null;
          isRunningRef.current = false;
        }
      }
    })();
  }, []);

  return { state, start, cancel };
}

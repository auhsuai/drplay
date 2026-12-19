/**
 * Drive sync for the "skip segments" feature.
 *
 * The local Dexie store is AUTHORITATIVE: every edit lands there first and the
 * UI reads from it, so a failed sync costs eventual consistency, never a lost
 * edit. This hook only keeps the shared `drplay_config.json` moving in both
 * directions.
 *
 * Why pull before push on mount: a write is last-writer-wins on `updatedAt`, so
 * pushing first would resurrect a segment the other device deleted *before* we
 * learn about the tombstone. Pulling first makes remote deletes win before we
 * publish anything of our own.
 */

import { useEffect } from "react";
import { SKIP_SEGMENTS_CHANGED_EVENT } from "../utils/skipSegments/repository";
import { pullSegments, pushSegments } from "../utils/skipSegments/sync";
import { useActiveAccountId } from "../utils/activeAccount";
import { isTelegramAccountId } from "../utils/accountIds";

/**
 * Collapse a burst of edits into one upload. A user dragging a segment's end
 * handle can emit a change per pointer move; each one is a full document
 * read+write on Drive, so the burst must not become N round-trips. 2s is long
 * enough to swallow a drag, short enough that a single edit still reaches Drive
 * before the user closes the app (the change event fires on save, not on drag,
 * so this is belt-and-braces).
 */
export const SEGMENT_PUSH_DEBOUNCE_MS = 2_000;

/**
 * Keep the segment document in sync with Drive while a token is available.
 *
 * Failures are logged inside the sync layer and never surfaced as UI error
 * state: the local store already holds the user's intent, so a transient
 * network problem must not look like data loss (or block editing offline).
 *
 * @param accessToken Drive access token, or null when signed out. A null token
 * simply stops all syncing: no listener, no request.
 */
export function useSkipSegmentsSync(accessToken: string | null): void {
  const activeAccountId = useActiveAccountId();
  // Telegram-active library owns no Google Drive document; do not sync.
  const syncToken = isTelegramAccountId(activeAccountId) ? null : accessToken;
  useEffect(() => {
    if (!syncToken) return;

    // A cancelled effect must not keep writing after unmount (a late push would
    // race the next session's pull). Read through a closure, like
    // rootReconciliation's `isCancelled`: a captured `let` would be frozen at
    // its initial value by control-flow analysis and the check would vanish.
    let cancelled = false;
    const isCancelled = () => cancelled;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;

    const runPullThenPush = async () => {
      if (isCancelled()) return;
      // Sequential on purpose: the pull must finish before the push reads the
      // local store, otherwise we would publish a state we are about to correct.
      await pullSegments(syncToken);
      if (isCancelled()) return;
      await pushSegments(syncToken);
    };

    void runPullThenPush();

    const onChanged = () => {
      if (isCancelled()) return;
      if (debounceTimer !== null) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        void pushSegments(syncToken);
      }, SEGMENT_PUSH_DEBOUNCE_MS);
    };

    // Coming back online is the one moment a failed push is worth retrying
    // without waiting for another edit.
    const onOnline = () => {
      void pushSegments(syncToken);
    };

    window.addEventListener(SKIP_SEGMENTS_CHANGED_EVENT, onChanged);
    window.addEventListener("online", onOnline);

    return () => {
      cancelled = true;
      window.removeEventListener(SKIP_SEGMENTS_CHANGED_EVENT, onChanged);
      window.removeEventListener("online", onOnline);
      if (debounceTimer !== null) clearTimeout(debounceTimer);
    };
  }, [syncToken]);
}

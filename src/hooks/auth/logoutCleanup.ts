import { invoke } from "@tauri-apps/api/core";
import { db } from "../../db/db";
import { wipeFileRowsForUser } from "../../db/fileRows";
import { CLEAR_LOCAL_CACHE_CMD } from "../../utils/cache";
import {
  deleteRefreshToken,
  readRefreshToken,
  revokeGoogleToken,
  stopProactiveRefresh,
} from "../../utils/apiClient";
import {
  clearAllMetadataCache,
  wipePersistedMetadataCache,
  wipePersistedMetadataCacheForUser,
} from "../../utils/metadata";
import { invalidateCurrentSession } from "../../utils/sessionGuard";
import { stopProSyncWorker } from "../../utils/proSyncManager";
import { purgeServiceWorkerByteCache } from "../../utils/swByteCachePurge";
import { discardAllUploads } from "../../utils/uploadQueue";
import { clearTelegramCopySessions } from "../../utils/telegramCopy";
import { clearDriveToTelegramCopySessions } from "../../utils/driveToTelegram";
import { wipeUploadFolderMapsForUser } from "../../utils/uploadFolderMapStore";
import { wipeUploadSessionsForUser } from "../../utils/uploadSessionStore";
import { clearFullSyncCheckpoint } from "../../workers/fullSyncCheckpoint";
import {
  DEFAULT_USER_EMAIL,
  getCurrentUserEmail,
} from "../../utils/storageKeys";
import { PLAYER_STOP_EVENT } from "../usePlayer";
import { classifyError } from "../useDriveShared";
import { logAuth } from "./authLog";
import { clearStoredCredentials } from "./credentialStorage";

// Dexie syncState key holding the Drive changes start-page token. Must stay
// byte-identical to START_PAGE_TOKEN_KEY in src/workers/syncState.ts (the
// worker module is deliberately NOT imported here — it would bundle the whole
// sync pipeline into the main thread just for one string constant).
export const SYNC_START_PAGE_TOKEN_KEY = "startPageToken";

// Same shape as the sync worker's isValidSyncOwnerEmail: the shared sentinel
// ("default") identifies no real account, so there is nothing reliably owned
// to wipe for it — wiping the sentinel could destroy another account's
// legacy-migrated rows.
const isValidLogoutWipeEmail = (email: string): boolean =>
  email.trim().length > 0 && email !== DEFAULT_USER_EMAIL;

export interface LogoutCleanupDeps {
  /**
   * Clears the logged-in state in ONE closure so the service keeps the exact
   * historical position and setter order:
   * setIsLoggedIn(false) -> setAccessToken(null) -> setUserProfile(null).
   * Called exactly once, right after the localStorage clear.
   */
  clearLoginState: () => void;
  /**
   * Reads onLogoutExtRef.current at CALL TIME (never captures the value): the
   * caller keeps a stable handleLogout while the callback identity stays fresh.
   */
  getOnLogoutExt: () => (() => void) | undefined;
}

/**
 * Runs the whole logout teardown, in the historical order (0 -> 17).
 *
 * - Steps 1..15 (invalidate, stop workers, read refresh token, clear LS,
 *   clear login state, backend/metadata/file/cursor wipes, revoke access then
 *   refresh, delete keyring) run here.
 * - USER_EMAIL_KEY is already gone by then, so any email-scoped cleanup in the
 *   caller's `onLogoutExt` must rely on a previously captured key.
 * - The caller's callback runs LAST (step 16); the guard reset in the hook's
 *   `finally` is step 17.
 *
 * Never throws: every step is either guarded by its own try/catch or backed by
 * a non-rejecting helper (revokeGoogleToken / deleteRefreshToken).
 */
export async function runLogoutCleanup(deps: LogoutCleanupDeps): Promise<void> {
  invalidateCurrentSession();
  // Await the abort handshake: the worker's in-flight Drive request must be
  // cancelled (and its page transaction settled) BEFORE the token and the
  // checkpoints below are torn down, otherwise a page could still be written
  // for an account that is already logging out. stopProSyncWorker never
  // rejects and is bounded by its own ack timeout, so logout cannot hang here.
  try {
    await stopProSyncWorker();
  } catch (e: unknown) {
    // Unreachable by contract, kept so the teardown below always runs.
    void logAuth(
      "warn",
      `Failed to stop the sync worker — continuing logout: ${classifyError(e)}`,
    );
  }

  // Account identity for the per-user DB wipe below must be captured BEFORE
  // the localStorage clear that follows (same reason refreshTokenToRevoke is
  // read first).
  const loggingOutEmail = getCurrentUserEmail();

  // Read the long-lived refresh token BEFORE the localStorage clear below:
  // readRefreshToken falls back to the legacy LS copy when the keyring read
  // fails, so reading after the clear would silently skip the revoke. A read
  // failure (keyring + LS both unreachable) must not block logout — log a warn
  // and continue; deleteRefreshToken below still wipes any keyring/LS residue.
  let refreshTokenToRevoke: string | null = null;
  try {
    refreshTokenToRevoke = await readRefreshToken();
  } catch (e: unknown) {
    void logAuth(
      "warn",
      `Failed to read refresh token for revoke — continuing logout: ${classifyError(e)}`,
    );
  }

  // clearStoredCredentials reads the token and removes all four credential keys
  // with per-key guards: a throwing getItem (SecurityError) no longer skips the
  // removals, which used to leave the access token behind and let the next
  // start silently restore the session.
  const clearedCredentials = clearStoredCredentials();
  const tokenToRevoke = clearedCredentials.token;
  if (clearedCredentials.readFailed) {
    void logAuth("warn", "auth-storage-clear-failed");
  }
  deps.clearLoginState();
  stopProactiveRefresh();
  window.dispatchEvent(new CustomEvent(PLAYER_STOP_EVENT));

  try {
    // clear_stream_token was removed from the backend during the Service
    // Worker migration (commit a134f77) — only clear_local_cache remains.
    await invoke(CLEAR_LOCAL_CACHE_CMD);
    clearAllMetadataCache();
  } catch (e: unknown) {
    void logAuth(
      "warn",
      `Failed to clear backend cache (clear_local_cache) — continuing logout: ${classifyError(e)}`,
    );
  }

  // Drop the stream proxy's cached Drive access token. The proxy is a separate
  // backend process holding an in-memory copy for the token's ~1h lifetime, so
  // without this a later GET /stream/... (possibly from the next account on the
  // same machine) keeps streaming with the pre-logout token. Independent block:
  // it must run even if clear_local_cache above threw. The revoke stays
  // best-effort, so this is defence in depth, not a substitute for it.
  try {
    await invoke("stream_proxy_clear_token");
  } catch (e: unknown) {
    void logAuth(
      "warn",
      `Failed to clear the stream-proxy token — continuing logout: ${classifyError(e)}`,
    );
  }

  // Account-boundary wipe #0: the SW's durable media-byte cache (`drplay-bytes`)
  // is keyed by account namespace, but the previous account's rows must not
  // survive logout on disk either — the helper posts PURGE_BYTE_CACHE to the SW
  // (or deletes the DB directly when no controller exists) and never throws.
  // Kept in its own try/catch so the teardown below always runs even if that
  // contract is ever broken.
  try {
    purgeServiceWorkerByteCache();
  } catch (e: unknown) {
    void logAuth(
      "warn",
      `auth-storage-clear-failed: byte-cache purge threw — continuing logout: ${classifyError(e)}`,
    );
  }

  // Account-boundary wipe: metadataCache IDB rows carry no userEmail, so
  // user A's cached title/artist/thumbnails must not survive logout for
  // user B. Fire-and-forget — IDB latency must not block logout; failures
  // are logged here and inside the wipe itself, never silent.
  void wipePersistedMetadataCache().catch((e: unknown) => {
    void logAuth(
      "warn",
      `Metadata persisted-cache wipe failed — continuing logout: ${classifyError(e)}`,
    );
  });

  // Account-boundary wipe #2 (schema v10): db.files rows are keyed
  // [userEmail+id], so only the logged-out account's mirror is removed —
  // other accounts' rows survive. Skipped when no real email was ever known
  // (see isValidLogoutWipeEmail). Fire-and-forget exactly like the metadata
  // wipe above: IDB latency must not block logout; failures are logged here
  // and inside the wipe itself, never silent, and logout never rejects
  // because of it.
  if (isValidLogoutWipeEmail(loggingOutEmail)) {
    void clearTelegramCopySessions(loggingOutEmail).catch((e: unknown) => {
      void logAuth(
        "warn",
        `Telegram copy sessions wipe failed — continuing logout: ${classifyError(e)}`,
      );
    });
    void clearDriveToTelegramCopySessions(loggingOutEmail).catch(
      (e: unknown) => {
        void logAuth(
          "warn",
          `Drive to Telegram copy sessions wipe failed — continuing logout: ${classifyError(e)}`,
        );
      },
    );
    void wipeFileRowsForUser(loggingOutEmail).catch((e: unknown) => {
      void logAuth(
        "warn",
        `Files persisted-wipe failed — continuing logout: ${classifyError(e)}`,
      );
    });

    // Account-boundary wipe #3 (P11): an `uploadSessions` row holds the
    // resumable session URI — a WRITE CREDENTIAL for one Drive file — so it
    // must not outlive the account that created it. Same fire-and-forget
    // contract as the two wipes above; the error message never carries the URI.
    void wipeUploadSessionsForUser(loggingOutEmail).catch((e: unknown) => {
      void logAuth(
        "warn",
        `Upload sessions wipe failed — continuing logout: ${classifyError(e)}`,
      );
    });
  }

  // In-memory upload queue: the previous account's jobs must not keep showing
  // in the panel or the badge. Memory only — no command is sent to Rust (its
  // in-flight transfers are simply abandoned) and the session rows above own
  // the DB wipe. Runs even when no email was known, since those jobs belong to
  // whoever just logged out regardless.
  discardAllUploads();

  // Account-boundary wipe #4 (P12d): the folder map a folder upload writes is
  // plain kv state with no account column, so it needs its own scoped wipe. It
  // runs AFTER `discardAllUploads()` on purpose: that call is what makes a late
  // engine event a no-op (see the queue's `hasUploadJob` guard), so by the time
  // this delete lands nothing can re-write a row for the account that left.
  // Fire-and-forget like the wipes above; the message never carries a folder id.
  if (isValidLogoutWipeEmail(loggingOutEmail)) {
    void wipeUploadFolderMapsForUser(loggingOutEmail).catch((e: unknown) => {
      void logAuth(
        "warn",
        `Upload folder maps wipe failed — continuing logout: ${classifyError(e)}`,
      );
    });
  }

  // Sync-cursor teardown: the Drive changes startPageToken in db.syncState
  // is account-scoped state — left behind, the NEXT login would delta-sync
  // the previous account's change window onto its own fresh mirror.
  // Deleted INDEPENDENTLY of the file wipe above (a failed wipe must not
  // preserve the stale cursor) and best-effort like every logout step:
  // failure logged, logout continues.
  void db.syncState.delete(SYNC_START_PAGE_TOKEN_KEY).catch((e: unknown) => {
    void logAuth(
      "warn",
      `Failed to delete sync startPageToken — continuing logout: ${classifyError(e)}`,
    );
  });

  // Full-sync resume data is account-scoped for the same reason: it holds the
  // interrupted pass's start token and per-chain page cursors. Left behind,
  // the NEXT login would resume the previous account's listing pass against
  // its own fresh mirror. Same best-effort contract as the cursor delete above
  // (clearFullSyncCheckpoint logs a warn itself and never rejects), so a
  // Dexie hiccup cannot break logout. Imported from the checkpoint module only
  // — the rest of the worker pipeline stays out of the main-thread bundle.
  void clearFullSyncCheckpoint();

  if (tokenToRevoke) {
    try {
      await revokeGoogleToken(tokenToRevoke);
    } catch (e: unknown) {
      void logAuth(
        "warn",
        `Google token revoke failed — token may remain valid server-side: ${classifyError(e)}`,
      );
    }
  }

  // Revoke the long-lived refresh token too: the Google revoke endpoint
  // accepts refresh tokens as well as access tokens, so a leaked refresh
  // credential cannot stay valid after logout. revokeGoogleToken never
  // throws (non-blocking, logs internally), so no local try/catch needed.
  if (refreshTokenToRevoke) {
    await revokeGoogleToken(refreshTokenToRevoke);
  }

  // Remove the long-lived refresh token from the OS credential vault
  // (keyring) — the LS copy is already cleared above. Fire-and-forget:
  // deleteRefreshToken never rejects, so a vault hiccup cannot break
  // logout (shared-machine safety: no credential residue).
  void deleteRefreshToken();

  deps.getOnLogoutExt()?.();
}

export interface GooglePartialCleanupDeps {
  /** Email of the Google account being disconnected (captured before LS clear). */
  googleEmail: string;
  /**
   * Clears the Google source from the store and recomputes primary/active from
   * the remaining Telegram source. Called once, right after the LS clear.
   */
  clearGoogleState: () => void;
}

/**
 * Partial disconnect of ONLY the Google source while a Telegram session stays
 * connected. Mirrors the Google-owned steps of runLogoutCleanup but never
 * touches Telegram files/state and never runs the caller's onLogoutExt (global
 * root keys are cleared only by a full logout; account scoping lands in Slice 4).
 * Never throws: every step is guarded/logged.
 */
export async function runGooglePartialCleanup(
  deps: GooglePartialCleanupDeps,
): Promise<void> {
  invalidateCurrentSession();
  try {
    await stopProSyncWorker();
  } catch (e: unknown) {
    void logAuth(
      "warn",
      `Failed to stop the sync worker — continuing Google disconnect: ${classifyError(e)}`,
    );
  }

  const googleEmail = deps.googleEmail.trim();
  const hasWipeEmail = isValidLogoutWipeEmail(googleEmail);

  let refreshTokenToRevoke: string | null = null;
  try {
    refreshTokenToRevoke = await readRefreshToken();
  } catch (e: unknown) {
    void logAuth(
      "warn",
      `Failed to read refresh token for revoke — continuing Google disconnect: ${classifyError(e)}`,
    );
  }

  const clearedCredentials = clearStoredCredentials();
  const tokenToRevoke = clearedCredentials.token;
  if (clearedCredentials.readFailed) {
    void logAuth("warn", "auth-storage-clear-failed");
  }
  deps.clearGoogleState();
  stopProactiveRefresh();
  window.dispatchEvent(new CustomEvent(PLAYER_STOP_EVENT));

  try {
    await invoke(CLEAR_LOCAL_CACHE_CMD);
    clearAllMetadataCache();
  } catch (e: unknown) {
    void logAuth(
      "warn",
      `Failed to clear backend cache (clear_local_cache) — continuing Google disconnect: ${classifyError(e)}`,
    );
  }

  try {
    await invoke("stream_proxy_clear_token");
  } catch (e: unknown) {
    void logAuth(
      "warn",
      `Failed to clear the stream-proxy token — continuing Google disconnect: ${classifyError(e)}`,
    );
  }

  try {
    purgeServiceWorkerByteCache();
  } catch (e: unknown) {
    void logAuth(
      "warn",
      `auth-storage-clear-failed: byte-cache purge threw — continuing Google disconnect: ${classifyError(e)}`,
    );
  }

  if (hasWipeEmail) {
    void clearTelegramCopySessions(googleEmail).catch((e: unknown) => {
      void logAuth(
        "warn",
        `Telegram copy sessions wipe failed — continuing Google disconnect: ${classifyError(e)}`,
      );
    });
    void clearDriveToTelegramCopySessions(googleEmail).catch((e: unknown) => {
      void logAuth(
        "warn",
        `Drive to Telegram copy sessions wipe failed — continuing Google disconnect: ${classifyError(e)}`,
      );
    });
    void wipePersistedMetadataCacheForUser(googleEmail).catch((e: unknown) => {
      void logAuth(
        "warn",
        `Metadata scoped-cache wipe failed — continuing Google disconnect: ${classifyError(e)}`,
      );
    });
    void wipeFileRowsForUser(googleEmail).catch((e: unknown) => {
      void logAuth(
        "warn",
        `Files persisted-wipe failed — continuing Google disconnect: ${classifyError(e)}`,
      );
    });
    void wipeUploadSessionsForUser(googleEmail).catch((e: unknown) => {
      void logAuth(
        "warn",
        `Upload sessions wipe failed — continuing Google disconnect: ${classifyError(e)}`,
      );
    });
  }

  discardAllUploads();

  if (hasWipeEmail) {
    void wipeUploadFolderMapsForUser(googleEmail).catch((e: unknown) => {
      void logAuth(
        "warn",
        `Upload folder maps wipe failed — continuing Google disconnect: ${classifyError(e)}`,
      );
    });
  }

  void db.syncState.delete(SYNC_START_PAGE_TOKEN_KEY).catch((e: unknown) => {
    void logAuth(
      "warn",
      `Failed to delete sync startPageToken — continuing Google disconnect: ${classifyError(e)}`,
    );
  });
  void clearFullSyncCheckpoint();

  if (tokenToRevoke) {
    try {
      await revokeGoogleToken(tokenToRevoke);
    } catch (e: unknown) {
      void logAuth(
        "warn",
        `Google token revoke failed — token may remain valid server-side: ${classifyError(e)}`,
      );
    }
  }

  if (refreshTokenToRevoke) {
    await revokeGoogleToken(refreshTokenToRevoke);
  }

  void deleteRefreshToken();
}

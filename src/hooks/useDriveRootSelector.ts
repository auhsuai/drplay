import { useCallback, useRef } from "react";
import { useShallow } from "zustand/react/shallow";
import { invoke } from "@tauri-apps/api/core";
import { t } from "i18next";
import { db } from "../db/db";
import { wipeFileRowsForUser } from "../db/fileRows";
import { getAppConfig } from "../utils/driveApi";
import { updateAppConfig } from "../utils/appConfigDoc";
import type { AppConfigDoc } from "../utils/appConfigDoc";
import { getValidToken } from "../utils/apiClient";
import { CLEAR_LOCAL_CACHE_CMD } from "../utils/cache";
import {
  MY_DRIVE_TAB,
  VIRTUAL_ROOT_ID,
  VIRTUAL_ROOT_NAME,
} from "../utils/driveConstants";
import {
  MAX_ROOT_FOLDERS,
  parseRootFolders,
  rootSource,
  type RootFolder,
} from "../utils/rootFolders";
import { countOtherAccountsRootFolders } from "../utils/rootFolderQuota";
import { useDriveStore } from "../store/driveStore";
import { captureError } from "../utils/errorLog";
import { showErrorToast } from "../utils/simpleToast";
import { getActiveAccountId } from "../utils/activeAccount";
import { isTelegramAccountId } from "../utils/accountIds";
import {
  isLegacyGoogleAccount,
  removeScopedValue,
  writeScopedValue,
} from "../utils/accountScopedStorage";
import {
  CURRENT_FOLDER_ID_KEY,
  CURRENT_FOLDER_NAME_KEY,
  DB_NAV_STATE_KEY,
  DEFAULT_USER_EMAIL,
  FOLDER_HISTORY_KEY,
  ROOT_FOLDER_KEY,
  ROOT_FOLDERS_KEY,
  ROOT_FOLDERS_UPDATED_KEY,
  accountDbNavStateKey,
} from "../utils/storageKeys";
import { classifyError } from "./useDriveShared";
import { isHhpandaGateEnabled } from "../utils/hhpandaGate";
import { stripHhpandaRoots, withHhpandaRoot } from "../utils/hhpandaRoot";

// The exact root-folder part of the shared config document. Kept so a failed
// cloud write can be retried later with the SAME payload/timestamp (never a
// freshly stamped one, which would silently supersede a newer remote config).
//
// This is a PART of `drplay_config.json`, not the whole document: the write
// path merges it onto whatever is on Drive (see appConfigDoc.ts) so the
// segment document and any future key survive a root-folder change.
interface PendingRootConfig {
  rootFolderId: string;
  rootFolderName: string;
  rootFolders: RootFolder[];
  updatedAt: number;
}

/**
 * Merge the root-folder keys of a commit onto the current document.
 *
 * Only these four keys are replaced: everything else in the document belongs
 * to another feature (or a future build) and is preserved by the spread.
 */
const applyRootFolders = (
  current: AppConfigDoc,
  pending: PendingRootConfig,
): AppConfigDoc => ({
  ...current,
  rootFolderId: pending.rootFolderId,
  rootFolderName: pending.rootFolderName,
  rootFolders: pending.rootFolders,
  updatedAt: pending.updatedAt,
});

export const useDriveRootSelector = () => {
  const {
    setAppRootFolder,
    setRootFolders,
    setCurrentFolderId,
    setCurrentFolderName,
    setFolderHistory,
    setConfigError,
    setConfigSync,
  } = useDriveStore(
    useShallow((state) => ({
      setAppRootFolder: state.setAppRootFolder,
      setRootFolders: state.setRootFolders,
      setCurrentFolderId: state.setCurrentFolderId,
      setCurrentFolderName: state.setCurrentFolderName,
      setFolderHistory: state.setFolderHistory,
      setConfigError: state.setConfigError,
      setConfigSync: state.setConfigSync,
    })),
  );

  // Last locally-applied commit whose cloud write was not confirmed.
  const pendingConfigRef = useRef<PendingRootConfig | null>(null);
  // Account that produced pendingConfigRef; a retry from another active
  // account (or Telegram) must not upload it with the wrong token.
  const pendingAccountRef = useRef<string | null>(null);
  // Retries are user-triggered and must never overlap (two concurrent uploads
  // could interleave search/PATCH and produce a duplicate config file).
  const retryingRef = useRef(false);

  // Single write path for the whole ordered root list. Applies localStorage +
  // in-memory state first (so the session is usable even when Drive is
  // unreachable), then invalidates the account-scoped mirror and saves ONE
  // config document. An invalid list is rejected before touching anything.
  const commitRootFolders = useCallback(
    async (roots: RootFolder[]): Promise<boolean> => {
      // The hidden HHPanda root is live-only; never parse/persist/cloud-sync it.
      const parsed = parseRootFolders(stripHhpandaRoots(roots));
      if (parsed === null) {
        void captureError({
          level: "error",
          source: "useDrive",
          message: "commit-roots-invalid: root folder list rejected by parser",
        });
        return false;
      }

      const primary = parsed[0];
      if (primary === undefined) {
        void captureError({
          level: "error",
          source: "useDrive",
          message: "commit-roots-invalid: empty root folder list",
        });
        return false;
      }
      const visibleRoots = withHhpandaRoot(parsed, isHhpandaGateEnabled());
      const isMulti = visibleRoots.length > 1;
      const accountId = getActiveAccountId();
      const totalRootCount =
        parsed.length + countOtherAccountsRootFolders(accountId);
      if (totalRootCount > MAX_ROOT_FOLDERS) {
        void captureError({
          level: "error",
          source: "useDrive",
          message: `commit-roots-over-cap: ${String(totalRootCount)} roots across accounts exceeds ${String(MAX_ROOT_FOLDERS)}`,
        });
        return false;
      }
      const isTelegramActive = isTelegramAccountId(accountId);
      // Copy so later store consumers cannot mutate the committed snapshot.
      const committedRoots = parsed.map((root) => ({ ...root }));
      // ONE timestamp for both the local version marker and the cloud save, so
      // init can tell this commit apart from an older remote config.
      const committedAt = Date.now();
      // The exact document this commit wants in Drive. Kept for the whole
      // function so ANY path that skips the upload (cleanup failure, no token,
      // false/throw) leaves a retryable payload instead of losing the intent.
      const payload: PendingRootConfig = {
        rootFolderId: primary.id,
        rootFolderName: primary.name,
        rootFolders: committedRoots,
        updatedAt: committedAt,
      };
      pendingConfigRef.current = payload;
      pendingAccountRef.current = accountId;

      writeScopedValue(
        ROOT_FOLDER_KEY,
        primary.id,
        accountId,
        "root-folder-write",
      );
      writeScopedValue(
        ROOT_FOLDERS_KEY,
        JSON.stringify(committedRoots),
        accountId,
        "root-folders-write",
      );
      writeScopedValue(
        ROOT_FOLDERS_UPDATED_KEY,
        String(committedAt),
        accountId,
        "root-folders-updated-write",
      );

      setRootFolders(visibleRoots);
      setAppRootFolder(primary.id);
      setCurrentFolderId(isMulti ? VIRTUAL_ROOT_ID : primary.id);
      setCurrentFolderName(
        isMulti
          ? VIRTUAL_ROOT_NAME
          : rootSource(primary) === "telegram"
            ? primary.name
            : MY_DRIVE_TAB,
      );
      setFolderHistory([]);

      // The persisted nav snapshot points into the OLD root set. Drop it before
      // the await-heavy cache/cloud work so a crash or a concurrently-started
      // init cannot restore navigation from the previous roots.
      removeScopedValue(
        CURRENT_FOLDER_ID_KEY,
        accountId,
        "current-folder-id-remove",
      );
      removeScopedValue(
        CURRENT_FOLDER_NAME_KEY,
        accountId,
        "current-folder-name-remove",
      );
      removeScopedValue(FOLDER_HISTORY_KEY, accountId, "folder-history-remove");
      try {
        await db.syncState.delete(accountDbNavStateKey(accountId));
        if (isLegacyGoogleAccount(accountId)) {
          await db.syncState.delete(DB_NAV_STATE_KEY);
        }
      } catch (err: unknown) {
        // Best effort: failing to clear the snapshot must never abort a commit
        // the user already sees applied in memory/localStorage.
        void captureError({
          level: "warn",
          source: "useDrive",
          message: `commit-nav-state-clear-failed: ${classifyError(err)}`,
        });
      }

      try {
        if (accountId === DEFAULT_USER_EMAIL) {
          // Sentinel owner (no real account email known yet): legacy rows have
          // no account fingerprint to scope by — keep the store-wide clear.
          await db.files.clear();
        } else {
          // Account-scoped invalidation (schema v10 scoping): a store-wide
          // clear would destroy every OTHER account's mirror too.
          await wipeFileRowsForUser(accountId);
        }
        await invoke(CLEAR_LOCAL_CACHE_CMD);
        // Active account switched mid-commit: the local commit above belongs
        // to the captured account; do not write cloud config for the new one.
        if (getActiveAccountId() !== accountId) return true;
        if (isTelegramActive) {
          // Telegram has no Google Drive source: local commit only.
          setConfigSync(null);
          pendingConfigRef.current = null;
          pendingAccountRef.current = null;
          return true;
        }
        const freshToken = await getValidToken();
        if (getActiveAccountId() !== accountId) return true;
        if (freshToken) {
          try {
            // Read-merge-write: only the root-folder keys are replaced, so the
            // segment document (and any other feature's key) survives. A failed
            // READ makes updateAppConfig refuse the write — the local commit
            // stands and the payload stays retryable.
            const saved = await updateAppConfig(freshToken, (current) =>
              applyRootFolders(current, payload),
            );
            if (getActiveAccountId() !== accountId) return true;
            if (!saved.ok) {
              // Local roots ARE applied (the user can work); only the cloud
              // write is unconfirmed, so the OTHER origin may still read the
              // previous document. Say so instead of implying success.
              void captureError({
                level: "warn",
                source: "useDrive",
                message: `save-config-unsaved: app config was not persisted to Drive (${saved.reason})`,
              });
              setConfigError(null);
              setConfigSync("unsaved");
              showErrorToast(t("folder_selection.roots_commit_failed"));
            } else {
              pendingConfigRef.current = null;
              pendingAccountRef.current = null;
              setConfigError(null);
              setConfigSync("saved");
            }
          } catch (err: unknown) {
            void captureError({
              level: "error",
              source: "useDrive",
              message: `save-config-failed: ${classifyError(err)}`,
            });
            if (getActiveAccountId() !== accountId) return true;
            setConfigError(null);
            setConfigSync("unsaved");
            showErrorToast(t("folder_selection.roots_commit_failed"));
          }
        } else {
          // No usable token: the upload never happened. The payload stays
          // pending so a later retry can still land it, and the user is told
          // the truth (no success).
          void captureError({
            level: "warn",
            source: "useDrive",
            message: "save-config-unsaved: no valid token, app config unsent",
          });
          setConfigError(null);
          setConfigSync("unsaved");
          showErrorToast(t("folder_selection.roots_commit_failed"));
        }
      } catch (e: unknown) {
        void captureError({
          level: "error",
          source: "useDrive",
          message: `root-select-cleanup-failed: ${classifyError(e)}`,
        });
        // The cache/cloud stage aborted before the upload: the local commit
        // still stands, but Drive was never told. Keep the payload pending and
        // report a recoverable sync failure instead of implying success.
        setConfigError(null);
        setConfigSync("unsaved");
        showErrorToast(t("folder_selection.roots_commit_failed"));
      }
      return true;
    },
    [
      setAppRootFolder,
      setRootFolders,
      setCurrentFolderId,
      setCurrentFolderName,
      setFolderHistory,
      setConfigError,
      setConfigSync,
    ],
  );

  // Retry the unconfirmed cloud write with the EXACT payload of the last local
  // commit. Never invents a new timestamp: a fresher document could clobber a
  // newer remote config written by the other build.
  // @returns true when the remote already holds this state (or the upload
  // succeeded); false when nothing was retried or the write is still unsaved.
  const retryConfigSync = useCallback(async (): Promise<boolean> => {
    const pending = pendingConfigRef.current;
    if (pending === null) return false;
    const accountId = getActiveAccountId();
    if (
      isTelegramAccountId(accountId) ||
      (pendingAccountRef.current !== null &&
        pendingAccountRef.current !== accountId)
    ) {
      return false;
    }
    // Single-flight: a second click must not run a concurrent read/upload.
    if (retryingRef.current) return false;
    retryingRef.current = true;
    try {
      const freshToken = await getValidToken();
      if (getActiveAccountId() !== accountId) return false;
      if (!freshToken) {
        void captureError({
          level: "warn",
          source: "useDrive",
          message: "config-retry-skipped-unavailable: no valid token",
        });
        setConfigSync("unsaved");
        return false;
      }
      const read = await getAppConfig(freshToken);
      if (read.status === "failed") {
        // The remote state is UNKNOWN: uploading now could overwrite a newer
        // config written by the other origin.
        void captureError({
          level: "warn",
          source: "useDrive",
          message: `config-retry-skipped-unavailable: ${read.reason}`,
        });
        setConfigSync("unsaved");
        return false;
      }
      if (read.status === "found") {
        const remoteUpdatedAt = read.config.updatedAt;
        if (
          typeof remoteUpdatedAt === "number" &&
          Number.isFinite(remoteUpdatedAt) &&
          remoteUpdatedAt > pending.updatedAt
        ) {
          // Someone else wrote a newer document: adopt it as the truth and
          // drop our stale pending payload instead of clobbering it.
          void captureError({
            level: "warn",
            source: "useDrive",
            message: "config-retry-superseded: remote config is newer",
          });
          pendingConfigRef.current = null;
          pendingAccountRef.current = null;
          setConfigSync("saved");
          return true;
        }
      }
      if (getActiveAccountId() !== accountId) return false;
      // missing, or found-but-not-newer: our payload is still the latest
      // intent. Merged, never written whole: the retry of a root-folder commit
      // must not delete the segment document that landed in the meantime.
      const saved = await updateAppConfig(freshToken, (current) =>
        applyRootFolders(current, pending),
      );
      if (getActiveAccountId() !== accountId) return false;
      if (saved.ok) {
        pendingConfigRef.current = null;
        pendingAccountRef.current = null;
        setConfigSync("saved");
      } else {
        setConfigSync("unsaved");
      }
      return saved.ok;
    } catch (e: unknown) {
      void captureError({
        level: "error",
        source: "useDrive",
        message: `config-retry-failed: ${classifyError(e)}`,
      });
      if (getActiveAccountId() !== accountId) return false;
      setConfigSync("unsaved");
      return false;
    } finally {
      retryingRef.current = false;
    }
  }, [setConfigSync]);

  // Backward-compatible wrapper: a single root named "My Drive".
  const handleSelectRootFolder = useCallback(
    async (folderId: string) => {
      await commitRootFolders([{ id: folderId, name: MY_DRIVE_TAB }]);
    },
    [commitRootFolders],
  );

  return { commitRootFolders, handleSelectRootFolder, retryConfigSync };
};

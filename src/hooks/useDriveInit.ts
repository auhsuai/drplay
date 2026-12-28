import { useEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import { useShallow } from "zustand/react/shallow";
import { db } from "../db/db";
import { MY_DRIVE_TAB, ROOT_FOLDER_ID } from "../utils/driveConstants";
import {
  ROOT_FOLDERS_SYNCED_EVENT,
  type RootFolder,
} from "../utils/rootFolders";
import { useDriveStore } from "../store/driveStore";
import { captureError } from "../utils/errorLog";
import { getActiveAccountId, useActiveAccountId } from "../utils/activeAccount";
import { isTelegramAccountId } from "../utils/accountIds";
import {
  isLegacyGoogleAccount,
  readScopedValue,
} from "../utils/accountScopedStorage";
import {
  CURRENT_FOLDER_ID_KEY,
  CURRENT_FOLDER_NAME_KEY,
  FOLDER_HISTORY_KEY,
  SORT_OPTION_KEY,
  DB_NAV_STATE_KEY,
  accountDbNavStateKey,
} from "../utils/storageKeys";
import { classifyError } from "./useDriveShared";
import {
  parseNavHistory,
  readLocalRootState,
  readLocalVersionMarker,
} from "./driveInit/rootConfig";
import {
  buildFallbackNavTarget,
  computeNavResume,
  type NavTarget,
} from "./driveInit/navigationHistory";
import {
  invalidateListingCacheForCurrentAccount,
  persistRootListLocally,
} from "./driveInit/rootCache";
import { reconcileRemoteRoots } from "./driveInit/rootReconciliation";
import { isHhpandaGateEnabled } from "../utils/hhpandaGate";
import { withHhpandaRoot } from "../utils/hhpandaRoot";

interface UseDriveInitParams {
  accessToken: string | null;
  isLoggedIn: boolean;
  hydratedRef: RefObject<boolean>;
  /** Bumped by the gate's Retry action to re-run this exact init path. */
  reloadNonce?: number;
}

// Mirrors AppShell's root `transition-all duration-700 ease-in-out`. Telegram
// roots are local, so without holding the locked (appRootFolder=null) state
// for that window the Google -> Telegram switch would skip the shell transition
// that the remote-reconcile Google path gets.
const SHELL_LOCK_TRANSITION_MS = 700;

// Restore the persisted nav snapshot for this account. A real Google account
// migrates the legacy unscoped syncState row once and deletes it, so another
// account can never inherit it; Telegram only reads its own scoped key.
async function readNavStateValue(accountId: string): Promise<unknown> {
  const key = accountDbNavStateKey(accountId);
  const scoped = await db.syncState.get(key);
  if (scoped !== undefined) return scoped.value;
  if (!isLegacyGoogleAccount(accountId)) return undefined;
  const legacy = await db.syncState.get(DB_NAV_STATE_KEY);
  if (legacy === undefined) return undefined;
  await db.syncState.put({ key, value: legacy.value });
  await db.syncState.delete(DB_NAV_STATE_KEY);
  return legacy.value;
}

export const useDriveInit = ({
  accessToken,
  isLoggedIn,
  hydratedRef,
  reloadNonce = 0,
}: UseDriveInitParams) => {
  const {
    setAppRootFolder,
    setRootFolders,
    setCurrentFolderId,
    setCurrentFolderName,
    setFolderHistory,
    setSortOption,
    setIsHydrated,
    setConfigError,
    setConfigSync,
  } = useDriveStore(
    useShallow((state) => ({
      setAppRootFolder: state.setAppRootFolder,
      setRootFolders: state.setRootFolders,
      setCurrentFolderId: state.setCurrentFolderId,
      setCurrentFolderName: state.setCurrentFolderName,
      setFolderHistory: state.setFolderHistory,
      setSortOption: state.setSortOption,
      setIsHydrated: state.setIsHydrated,
      setConfigError: state.setConfigError,
      setConfigSync: state.setConfigSync,
    })),
  );

  const activeAccountId = useActiveAccountId();

  // P2-04-8: tracks whether the PREVIOUS effect run was for an active login
  // session, so a logged-out -> logged-in transition can be told apart from a
  // mid-session re-init (token rotation).
  const sessionActiveRef = useRef(false);
  // Tracks which account the previous effect run initialized. A change means
  // a fresh init for the new account (reset store, restore its own nav/sort).
  const accountIdRef = useRef(activeAccountId);
  // Bumped when R2 sync restores the root-folder list; the main effect re-runs
  // and treats it as a first init (not a token-rotation re-init) so the roots
  // and the landing folder are applied without a relaunch.
  const [rootsSyncedNonce, setRootsSyncedNonce] = useState(0);
  const rootsSyncedRef = useRef(false);

  useEffect(() => {
    if (
      typeof window === "undefined" ||
      typeof window.addEventListener !== "function"
    ) {
      return;
    }
    const onRootsSynced = () => {
      rootsSyncedRef.current = true;
      setRootsSyncedNonce((nonce) => nonce + 1);
    };
    window.addEventListener(ROOT_FOLDERS_SYNCED_EVENT, onRootsSynced);
    return () => {
      window.removeEventListener(ROOT_FOLDERS_SYNCED_EVENT, onRootsSynced);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    const accountId = activeAccountId;
    const isTelegramActive = isTelegramAccountId(accountId);
    // Stale guard: if the active account changed while an await was in flight
    // (even before React's cleanup runs), this run must write nothing.
    const isCancelled = () => cancelled || getActiveAccountId() !== accountId;
    const accountChanged = accountIdRef.current !== accountId;
    if (accountChanged) {
      accountIdRef.current = accountId;
      hydratedRef.current = false;
    }

    // B12-1: a re-init is a re-run on an already-hydrated mount (typically the
    // ~45' proactive token rotation). It must not re-gate nav persistence nor
    // re-apply the persisted nav snapshot: the user may have navigated while
    // the re-verify is in flight, and overwriting that would revert their
    // position (the gated window would also silently drop their saves).
    // An account switch is NOT a re-init. A cloud-sync restore is also NOT a
    // re-init: it must apply the roots and land on them like a fresh init.
    const rootsSynced = rootsSyncedRef.current;
    rootsSyncedRef.current = false;
    const isReInit = !accountChanged && hydratedRef.current && !rootsSynced;
    if (!isReInit) {
      hydratedRef.current = false;
    }

    // P2-04-8: a NEW login session starts with isHydrated=false so the folder
    // gate waits for THIS run instead of reading appRootFolder=null (the
    // initial placeholder) as "no root configured". A mid-session re-init
    // (token rotation, B12-1) must NOT reset it: the previous root is kept, so
    // blanking the flag would only risk a gate blink on a no-root screen.
    const sessionActive =
      isLoggedIn && (isTelegramActive || accessToken !== null);
    const wasSessionActive = sessionActiveRef.current;
    if ((sessionActive && !wasSessionActive) || accountChanged) {
      setIsHydrated(false);
    }
    sessionActiveRef.current = sessionActive;

    if (accountChanged) {
      // Never let the previous account's root/nav/sort bleed into the new one
      // while its own init is in flight.
      setAppRootFolder(null);
      setRootFolders([]);
      setCurrentFolderId(ROOT_FOLDER_ID);
      setCurrentFolderName(MY_DRIVE_TAB);
      setFolderHistory([]);
      setConfigError(null);
      setConfigSync(null);
    }

    // One snapshot read of the ordered list + legacy primary (module
    // `driveInit/rootConfig`): re-reads localStorage on every call so the race
    // guard sees the latest commit.
    const initApp = async () => {
      // Outer try/finally guarantees hydration always reaches a safe state.
      // Even if initApp throws unexpectedly, the `finally` flips hydratedRef
      // true (unless the effect was cleaned up) so the nav-state save effect is
      // never permanently disabled. Without this, a rejected initApp would leave
      // hydratedRef.current=false forever and the app would silently stop
      // persisting navigation state.
      try {
        const savedSort = readScopedValue(
          SORT_OPTION_KEY,
          accountId,
          "sort-option-read",
        );
        if (savedSort) {
          setSortOption(savedSort);
        } else if (accountChanged) {
          setSortOption("modifiedTime desc");
        }

        // B12-3 (extended to the whole ordered list): snapshot the stored
        // roots + legacy primary before the first await. The user can commit a
        // new root list while this init is in flight; any later signature
        // mismatch means THIS run's remote config is stale and the user's
        // choice wins (no adopt, no LS write, no wipe, no nav restore).
        const localStateAtStart = readLocalRootState(true, accountId);
        const localRoots = localStateAtStart.roots;
        // Local commit marker (epoch ms): when it is NEWER than the remote
        // updatedAt, the local list is a commit whose cloud save has not landed
        // yet (or failed) and must win over the stale remote config.
        const localUpdatedAt = readLocalVersionMarker(accountId);
        // Rebased after this run writes its own LS snapshot, so the guard only
        // reports changes made by the USER, not by our persist step.
        let expectedSignature = localStateAtStart.signature;
        const rootChangedByUser = () =>
          readLocalRootState(false, accountId).signature !== expectedSignature;

        // Legacy nav row belongs to the first real Google account that boots;
        // move it out of the unscoped slot up front so a root-change or
        // unavailable branch cannot leave it behind for another account.
        if (isLegacyGoogleAccount(accountId)) {
          try {
            const scopedNavKey = accountDbNavStateKey(accountId);
            const legacyNav = await db.syncState.get(DB_NAV_STATE_KEY);
            if (legacyNav !== undefined) {
              const scopedNav = await db.syncState.get(scopedNavKey);
              if (scopedNav === undefined) {
                await db.syncState.put({
                  key: scopedNavKey,
                  value: legacyNav.value,
                });
              }
              await db.syncState.delete(DB_NAV_STATE_KEY);
            }
          } catch (e: unknown) {
            void captureError({
              level: "warn",
              source: "useDrive",
              message: `nav-state-migrate-failed: ${classifyError(e)}`,
            });
          }
        }

        // B12-5: set when this run's remote roots differ from the stored ones
        // — the cached listing is invalidated below and the persisted nav
        // snapshot (which points inside the OLD roots) must be discarded.
        let rootChanged = false;
        let roots: RootFolder[] = localRoots;
        // Set when the remote config is UNREADABLE and there is no usable local
        // copy. The app must not claim "you are new": leave the live state
        // untouched, flag the store and let the gate paint a retry surface.
        let configUnavailable = false;

        if (isLoggedIn && accessToken && !isTelegramActive) {
          // Reconcile local vs remote roots (driveInit/rootReconciliation):
          // select authoritative list -> verify every root -> decide fallback.
          // The helper never throws for cancellation; every path is an outcome
          // so the hook alone decides whether to write state.
          const outcome = await reconcileRemoteRoots({
            signal: controller.signal,
            localRoots,
            localUpdatedAt,
            isReInit,
            isCancelled,
            rootChangedByUser,
            accountId,
          });
          if (
            outcome.kind === "cancelled" ||
            outcome.kind === "account-changed"
          ) {
            return;
          }
          if (outcome.kind === "user-changed") {
            setConfigError(null);
            return;
          }
          if (outcome.kind === "keep-previous") {
            setConfigError(null);
            return;
          }
          if (outcome.kind === "config-unavailable") {
            configUnavailable = true;
          } else if (outcome.kind === "config-failed") {
            setConfigError(null);
            roots = [];
          } else {
            setConfigError(null);
            roots = outcome.roots;
            rootChanged = outcome.rootChanged;
          }
        } else {
          // Logged out or Telegram active: local scoped roots only, no Drive
          // reconcile. A stale config error must never survive the session.
          setConfigError(null);
        }

        if (isCancelled()) return;
        if (configUnavailable) {
          // Deliberately no appRootFolder/rootFolders write here: a null root
          // would read as "first run" and a non-empty root list must survive
          // the outage. The `finally` below still marks the session hydrated so
          // the gate can render the recoverable error surface.
          setConfigError("unavailable");
          return;
        }

        const visibleRoots = withHhpandaRoot(
          roots,
          isLoggedIn && isHhpandaGateEnabled(),
        );
        if (visibleRoots.length > 0) {
          const primaryRoot = visibleRoots[0];
          if (primaryRoot === undefined) {
            setAppRootFolder(null);
            setRootFolders([]);
            return;
          }
          // Only a mid-session switch (previous run already had a logged-in
          // session); initial boot/login must keep its existing timing.
          if (accountChanged && wasSessionActive && isTelegramActive) {
            await new Promise<void>((resolve) => {
              setTimeout(resolve, SHELL_LOCK_TRANSITION_MS);
            });
            if (isCancelled()) return;
          }
          const primaryId = primaryRoot.id;
          const isMulti = visibleRoots.length > 1;
          setRootFolders(visibleRoots);
          setAppRootFolder(primaryId);

          // Single place that writes the three nav fields, in the original
          // order (id -> name -> history). `history: undefined` means "leave
          // the live trail alone" (fallback keeps it; callers clear it).
          const applyNavTarget = (target: NavTarget) => {
            setCurrentFolderId(target.currentFolderId);
            setCurrentFolderName(target.currentFolderName);
            if (target.history !== undefined) {
              setFolderHistory(target.history);
            }
          };

          const fallbackToRoot = () => {
            applyNavTarget(buildFallbackNavTarget(primaryId, isMulti));
          };

          // B12-5: the configured roots changed in this run — the cached
          // listing was just invalidated and the persisted nav snapshot points
          // inside the OLD roots (out of the new scope). Land on the new root
          // instead of resuming a stale folder.
          if (rootChanged) {
            // The last in-loop check ran before the remote roots were applied;
            // a user commit landing since then must win over these writes.
            if (rootChangedByUser()) return;
            if (isCancelled()) return;
            const realPrimary = roots[0];
            if (realPrimary !== undefined) {
              persistRootListLocally(realPrimary.id, roots, accountId);
            }
            expectedSignature = readLocalRootState(false, accountId).signature;
            // Invalidate the local listing only when the configured roots
            // actually changed (account-scoped — see driveInit/rootCache).
            await invalidateListingCacheForCurrentAccount(accountId);
            if (isCancelled()) return;
            if (rootChangedByUser()) return;
            fallbackToRoot();
            setFolderHistory([]);
            return;
          }
          if (isReInit) {
            // B12-1: token-rotation re-verify with unchanged roots — leave
            // the live nav state alone. Re-applying the persisted snapshot
            // would revert navigation made while the re-verify was in flight.
            return;
          }

          try {
            const navValue = await readNavStateValue(accountId);
            if (isCancelled()) return;
            if (rootChangedByUser()) return;
            if (navValue) {
              const raw = navValue;
              if (typeof raw === "object" && "id" in raw) {
                const obj = raw as Record<string, unknown>;
                if (typeof obj.id === "string") {
                  applyNavTarget(
                    computeNavResume({
                      roots: visibleRoots,
                      savedId: obj.id,
                      savedName:
                        typeof obj.name === "string" ? obj.name : MY_DRIVE_TAB,
                      savedHistory: parseNavHistory(obj.history),
                      savedRootId:
                        typeof obj.rootId === "string" ? obj.rootId : undefined,
                    }),
                  );
                } else {
                  fallbackToRoot();
                }
              } else {
                fallbackToRoot();
              }
            } else {
              const savedCurrentId = readScopedValue(
                CURRENT_FOLDER_ID_KEY,
                accountId,
                "current-folder-id-read",
              );
              const savedCurrentName = readScopedValue(
                CURRENT_FOLDER_NAME_KEY,
                accountId,
                "current-folder-name-read",
              );
              const savedHistoryStr = readScopedValue(
                FOLDER_HISTORY_KEY,
                accountId,
                "folder-history-read",
              );

              if (savedCurrentId && savedCurrentName && savedHistoryStr) {
                let history: { id: string; name: string }[];
                try {
                  history = parseNavHistory(JSON.parse(savedHistoryStr));
                } catch (e: unknown) {
                  void captureError({
                    level: "warn",
                    source: "useDrive",
                    message: `nav-state-parse: corrupt localStorage folder history, ${classifyError(e)}`,
                  });
                  history = [];
                }
                applyNavTarget(
                  computeNavResume({
                    roots: visibleRoots,
                    savedId: savedCurrentId,
                    savedName: savedCurrentName,
                    savedHistory: history,
                  }),
                );
              } else {
                fallbackToRoot();
              }
            }
          } catch (e: unknown) {
            if (isCancelled()) return;
            void captureError({
              level: "warn",
              source: "useDrive",
              message: `nav-state-restore-failed: ${classifyError(e)}`,
            });
            fallbackToRoot();
          }
        } else {
          setAppRootFolder(null);
          setRootFolders([]);
        }
      } catch (e: unknown) {
        // Unexpected throw from initApp (e.g. an unhandled rejection). Fall back
        // to a safe state so the app is not stuck without an app root folder and
        // hydration still completes in the finally below.
        if (isCancelled()) return;
        void captureError({
          level: "error",
          source: "useDrive",
          message: `init-app-unexpected: ${classifyError(e)}`,
        });
        setAppRootFolder(null);
        setRootFolders([]);
      } finally {
        // Hydration safety: always flip to true unless the effect was cleaned up
        // (unmount / dependency change). If cancelled, a fresh effect run will
        // re-init with hydratedRef reset to false, so we must NOT hydrate here.
        // isHydrated rides the same guard: the cancelled run must not claim
        // the new session is settled before its own verify lands.
        if (!cancelled && getActiveAccountId() === accountId) {
          hydratedRef.current = true;
          setIsHydrated(true);
        }
      }
    };

    // Defensive net: initApp's own try/finally already guarantees hydration, but
    // this catch logs any rejection that escapes initApp instead of swallowing it.
    initApp().catch(
      (e: unknown) =>
        void captureError({
          level: "error",
          source: "useDrive",
          message: `init-app-failed: ${classifyError(e)}`,
        }),
    );

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [
    // Stable `useRef` handle owned by useDrive, passed in as a prop. ESLint
    // cannot prove it is stable, and listing it cannot cause a re-run.
    hydratedRef,
    isLoggedIn,
    accessToken,
    activeAccountId,
    // Retry nonce: App bumps it from the gate's "couldn't load" surface so the
    // retry re-runs THIS exact init path (no bespoke reload).
    reloadNonce,
    rootsSyncedNonce,
    setSortOption,
    setAppRootFolder,
    setRootFolders,
    setCurrentFolderId,
    setCurrentFolderName,
    setFolderHistory,
    setIsHydrated,
    setConfigError,
    setConfigSync,
  ]);
};

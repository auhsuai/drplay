import { useEffect, useRef, useState } from "react";
import type { ChangeEvent } from "react";
import type { TFunction } from "i18next";
import { useAccountSyncState } from "../../../../hooks/useAccountSyncState";
import { captureError } from "../../../../utils/errorLog";
import { getActiveAccountId } from "../../../../utils/activeAccount";
import { showErrorToast, showSuccessToast } from "../../../../utils/simpleToast";
import {
  getSyncMode,
  isSyncCategoryEnabled,
  isSyncEnabled,
  setSyncEnabled,
  subscribeSyncEnabled,
} from "../../../../utils/sync/syncSettings";
import type { SyncCategory } from "../../../../utils/sync/syncSettings";
import {
  applySyncImport,
  buildSyncExport,
  parseImportFile,
  planSyncImport,
  saveTextFile,
} from "../../../../utils/sync/syncTransfer";
import type { SyncImportPlan } from "../../../../utils/sync/syncTransfer";
import { LOG_SOURCE } from "./constants";
import { countPins, errorKind, syncStatusText } from "./model";

export function useSyncSection(t: TFunction) {
  /**
   * The READER, not the scheduler: mounting this panel must not bind a second
   * settings poll / history listener / single-flight lock next to the app
   * shell's. `useAccountSyncState` only observes the shared runner.
   */
  const sync = useAccountSyncState();

  const [enabled, setEnabledState] = useState(isSyncEnabled);
  const [mode, setModeState] = useState(getSyncMode);
  const [categories, setCategories] = useState<Record<SyncCategory, boolean>>(
    () => ({
      settings: isSyncCategoryEnabled("settings"),
      history: isSyncCategoryEnabled("history"),
      collections: isSyncCategoryEnabled("collections"),
    }),
  );
  const [isWipeOpen, setIsWipeOpen] = useState(false);
  const [isWiping, setIsWiping] = useState(false);
  const [wipeError, setWipeError] = useState<string | null>(null);
  /**
   * A parsed + planned import waiting for confirmation. Non-null IS "the dialog
   * is open": the plan is computed before anything is written, so closing the
   * dialog (Cancel/Escape/backdrop) leaves storage untouched by construction.
   */
  const [importPlan, setImportPlan] = useState<SyncImportPlan | null>(null);
  const [isImporting, setIsImporting] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  /**
   * Synchronous re-entrancy guard for the export: `isExporting` only flips true
   * after React renders, so two clicks in the same tick would open two native
   * save dialogs without this ref (same reason `useDownloadPathSetting` keeps a
   * `busyRef`).
   */
  const exportBusyRef = useRef(false);
  /** Hidden file picker: the native dialog is the only way a webview reads a file. */
  const importInputRef = useRef<HTMLInputElement>(null);

  /** A delete can outlive the section (the tab is switchable): no state then. */
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  /**
   * The mount flag, read through a CALL.
   *
   * A ref that is `true` survives every `await`, but TypeScript narrows the
   * property itself after the first `if (!mountedRef.current) return` — so a
   * second guard in the same handler would read as dead code exactly where the
   * stale-render case lives. Going through a function keeps each read honest.
   */
  const isMounted = () => mountedRef.current;

  /**
   * Follow the switch when something else writes it: another window, or the
   * logout/reset that clears storage. A checkbox that kept painting "on" while
   * the schedule was already gone would be the one lie this group must not tell.
   */
  useEffect(() => {
    const readSwitch = () => {
      setEnabledState(isSyncEnabled());
    };
    return subscribeSyncEnabled(readSwitch);
  }, []);

  const { isSyncing, isConfigured, status } = sync;
  /** Every action needs the switch, an idle runner and a reachable server. */
  const actionsDisabled = !enabled || isSyncing || !isConfigured;

  const statusText = syncStatusText(t, { isSyncing, isConfigured, status });

  const openWipe = () => {
    setWipeError(null);
    setIsWipeOpen(true);
  };

  const confirmWipe = () => {
    setIsWiping(true);
    setWipeError(null);
    void (async () => {
      try {
        const deleted = await sync.deleteCloud();
        if (!mountedRef.current) return;
        if (!deleted) {
          // Nothing was removed on the server: keep the dialog (and the switch)
          // exactly as they were, and say so instead of closing on a lie.
          setWipeError(t("settings.sync_wipe_failed"));
          return;
        }
        // Chrome's "Reset sync" also STOPS syncing once the cloud copy is gone.
        // Leaving the switch on would make the next automatic cycle upload
        // everything again and turn this delete into a no-op.
        setSyncEnabled(false);
        setEnabledState(false);
        setIsWipeOpen(false);
      } catch {
        // `deleteCloud()` is documented never to reject; this keeps a future
        // change to that contract from becoming an unhandled rejection in a
        // click handler (the hook has already logged the reason).
        if (mountedRef.current) setWipeError(t("settings.sync_wipe_failed"));
      } finally {
        if (mountedRef.current) setIsWiping(false);
      }
    })();
  };

  /**
   * Save all three documents — settings, watch history & positions, favorites,
   * playlists & pins — to a file the USER places.
   *
   * The file is only ever written to the path chosen in the OS save dialog (the
   * app never drops it into a folder of its own choosing), and the dialog is
   * pre-filled with a dated name the user can rename. Closing that dialog is a
   * decision, not a failure: nothing is written and no toast is shown. Only a
   * finished write reports success, and only a real failure turns red.
   *
   * Async because the two history documents come from IndexedDB and the write
   * itself is an IPC round-trip; a failed write is reported, never thrown.
   */
  const exportAll = () => {
    void (async () => {
      if (exportBusyRef.current) return;
      exportBusyRef.current = true;
      setIsExporting(true);
      try {
        const nowIso = new Date().toISOString();
        const doc = await buildSyncExport(nowIso, getActiveAccountId());
        const outcome = await saveTextFile({
          suggestedName: `drplay-sync-${nowIso.slice(0, 10)}.json`,
          text: JSON.stringify(doc, null, 2),
          title: t("settings.sync_export_title"),
        });
        if (!isMounted()) return;
        // Cancelled is a user decision, not a failure: no toast at all.
        if (outcome === "cancelled") return;
        if (outcome === "failed") {
          showErrorToast(t("settings.sync_export_failed"));
          return;
        }
        const watch = doc.documents["history-watch"];
        const collections = doc.documents["history-collections"];
        showSuccessToast(
          t("settings.sync_export_done", {
            settings: Object.keys(doc.documents.settings.settings).length,
            watch:
              watch.recentTracks.length +
              watch.playCounts.length +
              watch.folderVisits.length,
            collections:
              collections.favorites.length +
              collections.playlists.length +
              countPins(collections),
          }),
        );
      } finally {
        exportBusyRef.current = false;
        if (isMounted()) setIsExporting(false);
      }
    })();
  };

  /**
   * Read a picked file, then either refuse it (toast, ZERO writes) or open the
   * confirmation dialog with the real plan.
   *
   * The input's `value` is cleared FIRST so picking the same file twice in a row
   * still fires `change` (a file input does not re-emit for an unchanged path).
   */
  const pickImportFile = (event: ChangeEvent<HTMLInputElement>) => {
    const input = event.currentTarget;
    const file = input.files?.[0] ?? null;
    input.value = "";
    if (file === null) return;
    void (async () => {
      let text: string;
      try {
        text = await file.text();
      } catch (error) {
        // A locked/permission-denied file: nothing was read, nothing was written.
        void captureError({
          level: "warn",
          source: LOG_SOURCE,
          message: `import-read-failed error=${errorKind(error)}`,
        });
        showErrorToast(t("settings.sync_import_read_failed"));
        return;
      }
      if (!isMounted()) return;

      const nowIso = new Date().toISOString();
      const parsed = parseImportFile(text, nowIso);
      if (!parsed.ok) {
        // Not a DrPlay export (or a shape this build cannot read): no dialog,
        // because there is nothing to confirm away.
        showErrorToast(t("settings.sync_import_failed"));
        return;
      }

      try {
        const plan = await planSyncImport(
          parsed.file,
          getActiveAccountId(),
          nowIso,
        );
        if (!isMounted()) return;
        setImportPlan(plan);
      } catch (error) {
        // `planSyncImport` documents that it never rejects; this keeps a future
        // change to that contract from becoming an unhandled rejection here.
        void captureError({
          level: "error",
          source: LOG_SOURCE,
          message: `import-plan-failed error=${errorKind(error)}`,
        });
        if (!isMounted()) return;
        showErrorToast(t("settings.sync_import_failed"));
      }
    })();
  };

  /** Apply the confirmed plan through the shared write path, then report counts. */
  const confirmImport = () => {
    if (importPlan === null) return;
    setIsImporting(true);
    void (async () => {
      try {
        const result = await applySyncImport(importPlan, getActiveAccountId());
        if (!isMounted()) return;
        showSuccessToast(
          t("settings.sync_import_done", {
            settings: result.settings,
            watch: result.watch,
            collections: result.collections,
            skipped: result.skipped,
          }),
        );
      } catch (error) {
        // `applySyncImport` swallows its own failures and reports what it did
        // write; if that ever changes, the user must still learn the file did
        // not fully land.
        void captureError({
          level: "error",
          source: LOG_SOURCE,
          message: `import-apply-failed error=${errorKind(error)}`,
        });
        if (isMounted()) showErrorToast(t("settings.sync_import_failed"));
      } finally {
        if (isMounted()) setIsImporting(false);
        setImportPlan(null);
      }
    })();
  };

  return {
    sync,
    enabled,
    setEnabledState,
    mode,
    setModeState,
    categories,
    setCategories,
    isWipeOpen,
    setIsWipeOpen,
    isWiping,
    wipeError,
    setWipeError,
    importPlan,
    setImportPlan,
    isImporting,
    isExporting,
    importInputRef,
    status,
    statusText,
    actionsDisabled,
    isSyncing,
    openWipe,
    confirmWipe,
    exportAll,
    pickImportFile,
    confirmImport,
  };
}

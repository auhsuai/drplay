import { useEffect, useRef, useState } from "react";
import type { ChangeEvent, ComponentType } from "react";
import {
  ArrowLeftRight,
  Download,
  Heart,
  History,
  RefreshCw,
  Settings,
  Upload,
} from "lucide-react";
import { useTranslation } from "react-i18next";

import { ConfirmDialog } from "../../../components/ConfirmDialog";
import { OptionDropdown } from "../../../components/OptionDropdown";
import {
  SETTINGS_GROUP_CLASS,
  SETTINGS_GROUP_DESCRIPTION_CLASS,
  SETTINGS_ROW_CLASS,
  SWITCH_TRACK_CLASS,
  SettingsGroupHeader,
} from "../SettingsGroupHeader";
import { useAccountSyncState } from "../../../../hooks/useAccountSyncState";
import type enTranslation from "../../../../locales/en/translation.json";
import { captureError } from "../../../../utils/errorLog";
import { getActiveAccountId } from "../../../../utils/activeAccount";
import { showErrorToast, showSuccessToast } from "../../../../utils/simpleToast";
import {
  getSyncMode,
  isSyncCategoryEnabled,
  isSyncEnabled,
  setSyncCategoryEnabled,
  setSyncEnabled,
  setSyncMode,
  subscribeSyncEnabled,
} from "../../../../utils/sync/syncSettings";
import type { SyncCategory } from "../../../../utils/sync/syncSettings";
import type { SyncResultKind } from "../../../../utils/sync/syncState";
import {
  applySyncImport,
  buildSyncExport,
  parseImportFile,
  planSyncImport,
  saveTextFile,
} from "../../../../utils/sync/syncTransfer";
import type { SyncImportPlan } from "../../../../utils/sync/syncTransfer";

/**
 * A `settings.*` copy key derived from the shipped `en` resources.
 *
 * The repo type-checks translation keys against that JSON (`i18next.d.ts`), so
 * the tables below are typed with the same union: a typo is a compile error
 * instead of a missing string on screen. Only STRING-valued entries count — an
 * object branch (`playback_components`) is not a key you can render.
 */
type SettingsCopyKey = {
  [
    K in keyof typeof enTranslation.settings
  ]: (typeof enTranslation.settings)[K] extends string
    ? `settings.${K}`
    : never;
}[keyof typeof enTranslation.settings];

/**
 * The "Sync" group: what this device publishes to the account's sync server, and
 * the one destructive action that removes it.
 *
 * ## Why the master switch is state, not a read
 *
 * The switch is the only control here that changes what the REST of the app
 * does — it binds and unbinds the whole schedule. Reading `isSyncEnabled()` at
 * render would paint the right box and change nothing else, so the section keeps
 * the value in state, writes it through `setSyncEnabled` (which announces the
 * change in this window, see `SYNC_ENABLED_CHANGED_EVENT`) and derives every
 * other control's `disabled` from that one value. `useAccountSync` follows the
 * same announcement, so flipping this box starts or stops the timers without a
 * relaunch.
 *
 * ## Why the three category switches keep their own state
 *
 * `configuredCategories` on the hook is the snapshot the LAST cycle used; it can
 * only refresh when the engine runs, so binding a checkbox to it would make a
 * click look ignored until the next push (and impossible to see at all in manual
 * mode). The sub-switches therefore read `isSyncCategoryEnabled` once, keep the
 * value locally, and write through `setSyncCategoryEnabled` — the storage keys
 * stay the single source of truth, the local copy only mirrors them.
 *
 * ## Why export/import ignore the master switch
 *
 * The two file rows move EVERYTHING the sync feature knows — settings, watch
 * history & positions, favorites, playlists & pins — through a file the user picks on
 * THIS machine (`utils/sync/syncTransfer`), and they merge with the very same
 * rules the cloud path uses. No server, no account, no timer is involved, so
 * disabling them with the master switch would hide the only way to back up (or
 * carry off) a device whose sync is off — exactly the user who needs it. They
 * are therefore always enabled; only the cloud actions and the mode/category
 * controls follow the switch.
 */

/** Error-log source; keeps every line of this section greppable. */
const LOG_SOURCE = "settings/sync-section";

/** Error NAME only: a DOM/IndexedDB message can quote a path or a row payload. */
function errorKind(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

/**
 * Count pins defensively: a collections document from before Pin to Top has no
 * `pins` key, so the runtime shape is checked instead of trusting the type.
 */
function countPins(collections: { pins?: unknown }): number {
  return Array.isArray(collections.pins) ? collections.pins.length : 0;
}

const TILE_CLASS =
  "w-12 h-12 rounded-xl bg-brand-primary/10 flex items-center justify-center shrink-0";
const ICON_CLASS = "w-6 h-6 text-brand-text";
const LABEL_CLASS = "text-base font-semibold text-gray-900 dark:text-gray-100";
/** Same 14px muted line the group descriptions use. */
const NOTE_CLASS = SETTINGS_GROUP_DESCRIPTION_CLASS;

/** The Settings page's primary button, unchanged (change folder, open trash…). */
const PRIMARY_BUTTON_CLASS =
  "px-5 py-2.5 bg-brand-primary hover:bg-brand-hover text-white rounded-xl text-sm font-medium transition-all transform active:scale-95 shadow-sm border border-transparent disabled:opacity-50 disabled:cursor-not-allowed";
/**
 * The secondary button: a real button, not a line of text.
 *
 * Every colour is one this page already ships — the tint and hover are
 * `OptionDropdown`'s picker fill — so the four file/cloud buttons read as
 * clickable without introducing a fifth grey. The transparent 1px border keeps
 * the same box size without drawing an outline. `shrink-0` keeps them from
 * being squeezed by the label block.
 */
const SECONDARY_BUTTON_CLASS =
  "px-5 py-2.5 rounded-xl text-sm font-medium text-gray-900 dark:text-white bg-gray-100 dark:bg-[#1f2024] border border-transparent hover:bg-gray-200 dark:hover:bg-[#2a2b2f] transition-colors disabled:opacity-50 disabled:cursor-not-allowed shrink-0";
/**
 * The wipe trigger. Destructive red pair (`text-red-500 dark:text-red-400`),
 * the same one the app's error badges and delete actions use; the hover fill is
 * the dialog's own.
 */
const WIPE_BUTTON_CLASS =
  "px-5 py-2.5 rounded-xl text-sm font-medium text-red-500 dark:text-red-400 hover:bg-gray-100 dark:hover:bg-[#2a2b2f] transition-colors disabled:opacity-50 disabled:cursor-not-allowed shrink-0";

/** Reading time before the irreversible cloud delete can be confirmed. */
const WIPE_COUNTDOWN_SECONDS = 5;

/** Row copy + write target for one synced category, in the order users see it. */
const CATEGORY_ROWS: readonly {
  category: SyncCategory;
  labelKey: SettingsCopyKey;
  icon: ComponentType<{ className?: string; "aria-hidden"?: boolean | "true" }>;
}[] = [
  {
    category: "settings",
    labelKey: "settings.sync_cat_settings",
    icon: Settings,
  },
  {
    category: "history",
    labelKey: "settings.sync_cat_history",
    icon: History,
  },
  {
    category: "collections",
    labelKey: "settings.sync_cat_collections",
    icon: Heart,
  },
];

/** One status line per engine outcome: the row never invents a seventh state. */
const STATUS_TEXT_KEYS: Record<SyncResultKind, SettingsCopyKey> = {
  ok: "settings.sync_status_ok",
  offline: "settings.sync_status_offline",
  "not-configured": "settings.sync_status_not_configured",
  unauthorized: "settings.sync_status_unauthorized",
  error: "settings.sync_status_error",
  conflict: "settings.sync_status_conflict",
};

export function SyncSection() {
  const { t } = useTranslation();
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

  const statusText = (() => {
    if (isSyncing) return t("settings.sync_status_running");
    // An unconfigured Worker makes every request a no-op, so saying "never
    // synced" (or a stale `ok`) would describe something that cannot happen.
    if (!isConfigured) return t("settings.sync_status_not_configured");
    if (status.result === null) return t("settings.sync_status_never");
    return t(STATUS_TEXT_KEYS[status.result]);
  })();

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

  return (
    <div data-testid="sync-section" className={SETTINGS_GROUP_CLASS}>
      <SettingsGroupHeader
        title={t("settings.sync_section")}
        description={t("settings.sync_desc")}
      />

      {/* Master switch: the one control that binds/unbinds the whole schedule. */}
      <div className={SETTINGS_ROW_CLASS}>
        <div className="flex items-center gap-4 min-w-0">
          <div className={TILE_CLASS}>
            <RefreshCw aria-hidden="true" className={ICON_CLASS} />
          </div>
          <p className={LABEL_CLASS}>{t("settings.sync_enable")}</p>
        </div>
        <label className="relative inline-flex items-center cursor-pointer">
          <span className="sr-only">{t("settings.sync_enable")}</span>
          <input
            type="checkbox"
            checked={enabled}
            onChange={(e) => {
              setSyncEnabled(e.target.checked);
              setEnabledState(e.target.checked);
            }}
            className="sr-only peer"
          />
          <div className={SWITCH_TRACK_CLASS}></div>
        </label>
      </div>

      {/* Turned off: say exactly what that means for the data on this machine. */}
      {enabled ? null : (
        <p className={`px-3 ${NOTE_CLASS}`}>{t("settings.sync_off_note")}</p>
      )}

      {/* Mode: automatic (background) vs manual (buttons only). */}
      <div className={SETTINGS_ROW_CLASS}>
        <div className="flex items-center gap-4 min-w-0">
          <div className={TILE_CLASS}>
            <ArrowLeftRight aria-hidden="true" className={ICON_CLASS} />
          </div>
          <div className="min-w-0">
            <p className={LABEL_CLASS}>{t("settings.sync_mode")}</p>
            <p className={NOTE_CLASS}>
              {mode === "auto"
                ? t("settings.sync_mode_auto_note")
                : t("settings.sync_mode_manual_note")}
            </p>
          </div>
        </div>
        <div className="shrink-0">
          <OptionDropdown
            ariaLabel={t("settings.sync_mode")}
            value={mode}
            disabled={!enabled}
            options={[
              {
                value: "auto",
                label: t("settings.sync_mode_auto"),
              },
              {
                value: "manual",
                label: t("settings.sync_mode_manual"),
              },
            ]}
            onChange={(next) => {
              const picked = next === "manual" ? "manual" : "auto";
              setSyncMode(picked);
              setModeState(picked);
            }}
          />
        </div>
      </div>

      {/* Per-category sub-switches: three peers, each one storage key. */}
      {CATEGORY_ROWS.map((row) => (
        <div key={row.category} className={SETTINGS_ROW_CLASS}>
          <div className="flex items-center gap-4 min-w-0">
            <div className={TILE_CLASS}>
              <row.icon aria-hidden="true" className={ICON_CLASS} />
            </div>
            <p className={LABEL_CLASS}>{t(row.labelKey)}</p>
          </div>
          <label className="relative inline-flex items-center cursor-pointer">
            <span className="sr-only">{t(row.labelKey)}</span>
            <input
              type="checkbox"
              checked={categories[row.category]}
              disabled={!enabled}
              onChange={(e) => {
                const next = e.target.checked;
                setSyncCategoryEnabled(row.category, next);
                setCategories((current) => ({
                  ...current,
                  [row.category]: next,
                }));
              }}
              className="sr-only peer"
            />
            <div className={SWITCH_TRACK_CLASS}></div>
          </label>
        </div>
      ))}

      {/* The three manual actions. */}
      <div className="flex flex-wrap items-center gap-2 px-3">
        <button
          type="button"
          onClick={() => {
            void sync.runNow();
          }}
          disabled={actionsDisabled}
          className={PRIMARY_BUTTON_CLASS}
        >
          {t("settings.sync_now")}
        </button>
        <button
          type="button"
          onClick={() => {
            void sync.uploadNow();
          }}
          disabled={actionsDisabled}
          className={SECONDARY_BUTTON_CLASS}
        >
          {t("settings.sync_upload")}
        </button>
        <button
          type="button"
          onClick={() => {
            void sync.downloadNow();
          }}
          disabled={actionsDisabled}
          className={SECONDARY_BUTTON_CLASS}
        >
          {t("settings.sync_download")}
        </button>
      </div>

      {/* Local file transfer: all three documents, never gated by the master
          switch (see the component comment). */}
      <div className={SETTINGS_ROW_CLASS}>
        <div className="flex items-center gap-4 min-w-0">
          <div className={TILE_CLASS}>
            <Download aria-hidden="true" className={ICON_CLASS} />
          </div>
          <div className="min-w-0">
            <p className={LABEL_CLASS}>{t("settings.sync_export")}</p>
            <p className={NOTE_CLASS}>{t("settings.sync_export_note")}</p>
          </div>
        </div>
        <div className="shrink-0">
          <button
            type="button"
            onClick={exportAll}
            disabled={isExporting}
            className={SECONDARY_BUTTON_CLASS}
          >
            {t("settings.sync_export_action")}
          </button>
        </div>
      </div>

      <div className={SETTINGS_ROW_CLASS}>
        <div className="flex items-center gap-4 min-w-0">
          <div className={TILE_CLASS}>
            <Upload aria-hidden="true" className={ICON_CLASS} />
          </div>
          <div className="min-w-0">
            <p className={LABEL_CLASS}>{t("settings.sync_import")}</p>
            <p className={NOTE_CLASS}>{t("settings.sync_import_note")}</p>
          </div>
        </div>
        <div className="shrink-0">
          <button
            type="button"
            onClick={() => importInputRef.current?.click()}
            className={SECONDARY_BUTTON_CLASS}
          >
            {t("settings.sync_import_action")}
          </button>
          {/* `hidden`, not `sr-only`: the button above is the only correct way
              in (the native picker opens on its click). */}
          <input
            ref={importInputRef}
            data-testid="sync-import-input"
            type="file"
            accept=".json,application/json"
            className="hidden"
            onChange={pickImportFile}
          />
        </div>
      </div>

      {/* Status: announced, because a cycle finishes while the user is looking
          somewhere else. The destructive wipe action shares this row (cloud
          copy only, and it turns sync off). */}
      <div
        data-testid="sync-status"
        aria-live="polite"
        className="flex items-center justify-between gap-4 px-3"
      >
        <div className="min-w-0 flex flex-col gap-1">
          <p className={NOTE_CLASS}>{statusText}</p>
          {status.at === null ? null : (
            <p className={NOTE_CLASS}>
              {t("settings.sync_status_last", {
                time: new Date(status.at).toLocaleString(),
              })}
            </p>
          )}
        </div>
        <button
          type="button"
          onClick={openWipe}
          disabled={isSyncing || isWiping}
          className={WIPE_BUTTON_CLASS}
        >
          {t("settings.sync_wipe_cloud")}
        </button>
      </div>

      <ConfirmDialog
        isOpen={isWipeOpen}
        title={t("settings.sync_wipe_title")}
        body={t("settings.sync_wipe_body")}
        confirmLabel={t("settings.sync_wipe_confirm")}
        cancelLabel={t("common.cancel")}
        isOperating={isWiping}
        countdownSeconds={WIPE_COUNTDOWN_SECONDS}
        countdownOnlyBlocksConfirm
        confirmVariant="destructive"
        {...(wipeError === null ? {} : { errorMessage: wipeError })}
        onClose={() => {
          setIsWipeOpen(false);
          setWipeError(null);
        }}
        onConfirm={confirmWipe}
      />

      {/* Import confirmation: the plan is already computed, so these five
          numbers are what WILL happen, not an estimate. Cancel writes nothing. */}
      <ConfirmDialog
        isOpen={importPlan !== null}
        title={t("settings.sync_import_title")}
        body={t("settings.sync_import_preview_body", {
          settings: importPlan === null ? 0 : importPlan.totals.settings,
          watch: importPlan === null ? 0 : importPlan.totals.watch,
          collections: importPlan === null ? 0 : importPlan.totals.collections,
          unchanged: importPlan === null ? 0 : importPlan.totals.unchanged,
          skipped: importPlan === null ? 0 : importPlan.totals.skipped,
        })}
        confirmLabel={t("settings.sync_import_confirm")}
        cancelLabel={t("common.cancel")}
        isOperating={isImporting}
        onClose={() => {
          setImportPlan(null);
        }}
        onConfirm={confirmImport}
      />
    </div>
  );
}

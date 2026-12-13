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

import { ConfirmDialog } from "../../components/ConfirmDialog";
import { OptionDropdown } from "../../components/OptionDropdown";
import {
  SETTINGS_GROUP_CLASS,
  SETTINGS_GROUP_DESCRIPTION_CLASS,
  SETTINGS_ROW_CLASS,
  SWITCH_TRACK_CLASS,
  SettingsGroupHeader,
} from "./SettingsGroupHeader";
import { useAccountSyncState } from "../../../hooks/useAccountSyncState";
import type enTranslation from "../../../locales/en/translation.json";
import { showErrorToast, showSuccessToast } from "../../../utils/simpleToast";
import {
  getSyncMode,
  isSyncCategoryEnabled,
  isSyncEnabled,
  setSyncCategoryEnabled,
  setSyncEnabled,
  setSyncMode,
  subscribeSyncEnabled,
} from "../../../utils/sync/syncSettings";
import type { SyncCategory } from "../../../utils/sync/syncSettings";
import type { SyncResultKind } from "../../../utils/sync/syncState";
import {
  applyImport,
  buildSettingsExport,
  downloadTextFile,
  parseSettingsExport,
  planImport,
} from "../../../utils/sync/syncTransfer";
import type { ImportPlan } from "../../../utils/sync/syncTransfer";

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
 * The two file rows move settings through a file the user picks on THIS machine
 * (`utils/sync/syncTransfer`): no server, no account, no timer. Disabling them
 * with the master switch would hide the one way to carry settings off a device
 * that has sync turned off — exactly the user who needs it. They are therefore
 * always enabled; only the cloud actions and the mode/category controls follow
 * the switch.
 */
const TILE_CLASS =
  "w-12 h-12 rounded-xl bg-brand-primary/10 flex items-center justify-center shrink-0";
const ICON_CLASS = "w-6 h-6 text-brand-text";
const LABEL_CLASS = "text-base font-semibold text-gray-900 dark:text-gray-100";
/** Same 14px muted line the group descriptions use. */
const NOTE_CLASS = SETTINGS_GROUP_DESCRIPTION_CLASS;

/** The Settings page's primary button, unchanged (change folder, open trash…). */
const PRIMARY_BUTTON_CLASS =
  "px-5 py-2.5 bg-brand-primary hover:bg-brand-hover text-white rounded-xl text-sm font-medium transition-all transform active:scale-95 shadow-sm border border-transparent disabled:opacity-50 disabled:cursor-not-allowed";
/** The muted secondary button, unchanged (the config-sync retry row). */
const MUTED_BUTTON_CLASS =
  "px-5 py-2.5 rounded-xl text-sm font-medium text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-white transition-colors disabled:opacity-50 disabled:cursor-not-allowed shrink-0";
/**
 * The wipe trigger. No new colour: the amber pair is the one the "saved on this
 * device only" warning already uses, and the hover fill is the dialog's own.
 */
const WIPE_BUTTON_CLASS =
  "px-5 py-2.5 rounded-xl text-sm font-medium text-amber-600 dark:text-amber-400 hover:bg-gray-100 dark:hover:bg-[#2a2b2f] transition-colors disabled:opacity-50 disabled:cursor-not-allowed shrink-0";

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
   * A parsed import waiting for confirmation. Non-null IS "the dialog is open":
   * the plan is computed before anything is written, so closing the dialog
   * (Cancel/Escape/backdrop) leaves storage untouched by construction.
   */
  const [importPlan, setImportPlan] = useState<ImportPlan | null>(null);
  const [isImporting, setIsImporting] = useState(false);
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
   * Save the allowlisted settings as a JSON file.
   *
   * Synchronous by design: `downloadTextFile` never throws, so the success toast
   * can be shown immediately — it reports what went INTO the file (the collected
   * key count), not a guess about where the OS put it.
   */
  const exportSettings = () => {
    const nowIso = new Date().toISOString();
    const doc = buildSettingsExport(nowIso);
    downloadTextFile(
      `drplay-settings-${nowIso.slice(0, 10)}.json`,
      JSON.stringify(doc, null, 2),
    );
    showSuccessToast(
      t("settings.sync_export_done", {
        count: Object.keys(doc.settings).length,
      }),
    );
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
      } catch {
        // A locked/permission-denied file: nothing was read, nothing was written.
        showErrorToast(t("settings.sync_import_read_failed"));
        return;
      }
      if (!mountedRef.current) return;
      const parsed = parseSettingsExport(text);
      if (!parsed.ok) {
        // Wrong file entirely: no dialog, so there is nothing to confirm away.
        showErrorToast(t("settings.sync_import_failed"));
        return;
      }
      setImportPlan(planImport(parsed.doc));
    })();
  };

  /** Apply the confirmed plan through the shared write path, then report counts. */
  const confirmImport = () => {
    if (importPlan === null) return;
    setIsImporting(true);
    try {
      const result = applyImport(importPlan);
      showSuccessToast(
        t("settings.sync_import_done", {
          count: result.applied,
          skipped: result.skipped,
        }),
      );
    } catch {
      // `applyImport` is documented never to throw; if that ever changes, the
      // user must still learn that the file did not fully land.
      showErrorToast(t("settings.sync_import_failed"));
    } finally {
      setIsImporting(false);
      setImportPlan(null);
    }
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
          className={MUTED_BUTTON_CLASS}
        >
          {t("settings.sync_upload")}
        </button>
        <button
          type="button"
          onClick={() => {
            void sync.downloadNow();
          }}
          disabled={actionsDisabled}
          className={MUTED_BUTTON_CLASS}
        >
          {t("settings.sync_download")}
        </button>
      </div>

      {/* Local file transfer. Deliberately NOT gated by the master switch: a
          file on disk is not the sync server, and this is the only way to move
          settings off a device whose sync is off (see the component comment). */}
      <div className={SETTINGS_ROW_CLASS}>
        <div className="flex items-center gap-4 min-w-0">
          <div className={TILE_CLASS}>
            <Download aria-hidden="true" className={ICON_CLASS} />
          </div>
          <p className={LABEL_CLASS}>{t("settings.sync_export")}</p>
        </div>
        <button
          type="button"
          onClick={exportSettings}
          className={MUTED_BUTTON_CLASS}
        >
          {t("settings.sync_export")}
        </button>
      </div>

      <div className={SETTINGS_ROW_CLASS}>
        <div className="flex items-center gap-4 min-w-0">
          <div className={TILE_CLASS}>
            <Upload aria-hidden="true" className={ICON_CLASS} />
          </div>
          <p className={LABEL_CLASS}>{t("settings.sync_import")}</p>
        </div>
        <div className="shrink-0">
          <button
            type="button"
            onClick={() => importInputRef.current?.click()}
            className={MUTED_BUTTON_CLASS}
          >
            {t("settings.sync_import")}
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
          somewhere else. */}
      <div
        data-testid="sync-status"
        aria-live="polite"
        className="flex flex-col gap-1 px-3"
      >
        <p className={NOTE_CLASS}>{statusText}</p>
        {status.at === null ? null : (
          <p className={NOTE_CLASS}>
            {t("settings.sync_status_last", {
              time: new Date(status.at).toLocaleString(),
            })}
          </p>
        )}
      </div>

      {/* The one destructive row: cloud copy only, and it turns sync off. */}
      <div className="flex items-center px-3">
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
        {...(wipeError === null ? {} : { errorMessage: wipeError })}
        onClose={() => {
          setIsWipeOpen(false);
          setWipeError(null);
        }}
        onConfirm={confirmWipe}
      />

      {/* Import confirmation: the plan is already computed, so these counts are
          what WILL happen, not an estimate. Cancel writes nothing. */}
      <ConfirmDialog
        isOpen={importPlan !== null}
        title={t("settings.sync_import_title")}
        body={t("settings.sync_import_preview_body", {
          changes:
            importPlan === null ? 0 : Object.keys(importPlan.toApply).length,
          skipped:
            importPlan === null
              ? 0
              : importPlan.rejectedKeys.length +
                importPlan.invalidValues.length,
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

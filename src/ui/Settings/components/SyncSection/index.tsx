import {
  ArrowLeftRight,
  Download,
  RefreshCw,
  Upload,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { ConfirmDialog } from "../../../components/ConfirmDialog";
import { OptionDropdown } from "../../../components/OptionDropdown";
import {
  SETTINGS_GROUP_CLASS,
  SETTINGS_ROW_CLASS,
  SWITCH_TRACK_CLASS,
  SettingsGroupHeader,
} from "../SettingsGroupHeader";
import {
  setSyncCategoryEnabled,
  setSyncEnabled,
  setSyncMode,
} from "../../../../utils/sync/syncSettings";
import {
  CATEGORY_ROWS,
  ICON_CLASS,
  LABEL_CLASS,
  NOTE_CLASS,
  PRIMARY_BUTTON_CLASS,
  SECONDARY_BUTTON_CLASS,
  TILE_CLASS,
  WIPE_BUTTON_CLASS,
  WIPE_COUNTDOWN_SECONDS,
} from "./constants";
import { useSyncSection } from "./useSyncSection";

export function SyncSection() {
  const { t } = useTranslation();
  const {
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
  } = useSyncSection(t);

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

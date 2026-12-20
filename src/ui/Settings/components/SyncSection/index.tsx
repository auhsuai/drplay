import { Download, Upload } from "lucide-react";
import { useTranslation } from "react-i18next";
import { ConfirmDialog } from "../../../components/ConfirmDialog";
import {
  SETTINGS_GROUP_CLASS,
  SETTINGS_ROW_CLASS,
  SettingsGroupHeader,
} from "../SettingsGroupHeader";
import {
  ICON_CLASS,
  LABEL_CLASS,
  NOTE_CLASS,
  SECONDARY_BUTTON_CLASS,
  TILE_CLASS,
  WIPE_BUTTON_CLASS,
  WIPE_COUNTDOWN_SECONDS,
} from "./constants";
import { useSyncSection } from "./useSyncSection";
import { SyncSettingsControls } from "./SyncSettingsControls";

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

      <SyncSettingsControls
        t={t}
        enabled={enabled}
        setEnabledState={setEnabledState}
        mode={mode}
        setModeState={setModeState}
        categories={categories}
        setCategories={setCategories}
        actionsDisabled={actionsDisabled}
        sync={sync}
      />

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

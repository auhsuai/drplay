import { useTranslation } from "react-i18next";
import {
  SETTINGS_GROUP_CLASS,
  SettingsGroupHeader,
} from "../SettingsGroupHeader";
import { SyncSettingsControls } from "./SyncSettingsControls";
import { SyncTransferRows } from "./SyncTransferRows";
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

      <SyncTransferRows
        t={t}
        isExporting={isExporting}
        exportAll={exportAll}
        importInputRef={importInputRef}
        pickImportFile={pickImportFile}
        statusText={statusText}
        status={status}
        openWipe={openWipe}
        isSyncing={isSyncing}
        isWiping={isWiping}
        isWipeOpen={isWipeOpen}
        wipeError={wipeError}
        setIsWipeOpen={setIsWipeOpen}
        setWipeError={setWipeError}
        confirmWipe={confirmWipe}
        importPlan={importPlan}
        isImporting={isImporting}
        setImportPlan={setImportPlan}
        confirmImport={confirmImport}
      />
    </div>
  );
}

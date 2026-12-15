import { useState } from "react";
import { useTranslation } from "react-i18next";

import { OptionDropdown } from "../../components/OptionDropdown";
import {
  UPLOAD_CONFLICT_MODES,
  getUploadConflictMode,
  setUploadConflictMode,
  type UploadConflictMode,
} from "../../../utils/uploadSettings";

/**
 * Conflict policy picker. Uses the shipped `OptionDropdown` (same wrapper as
 * `UploadChunkDropdown`) with wider trigger/menu classes because the option
 * labels are full sentences describing what happens automatically.
 *
 * Local state exists only to re-render the trigger after a pick: the source of
 * truth is localStorage (`uploadSettings`), which the upload flow reads when it
 * is wired to this setting.
 */
const CONFLICT_TRIGGER_CLASS =
  "flex items-center gap-3 bg-gray-100 dark:bg-[#1f2024] text-gray-900 dark:text-white text-sm font-medium rounded-xl px-4 py-2.5 hover:bg-gray-200 dark:hover:bg-[#2a2b2f] transition-all duration-200 w-64 sm:w-80 justify-between focus:outline-none focus:ring-2 focus:ring-brand-primary/40 group";

const CONFLICT_MENU_CLASS =
  "absolute right-0 top-full mt-2 w-72 sm:w-[26rem] bg-white dark:bg-[#2a2b2f] rounded-xl shadow-xl p-1 z-50 flex flex-col transform origin-top-right transition-all animate-in fade-in zoom-in-95 duration-200";

const CONFLICT_LABEL_KEY = {
  ask: "settings.upload_conflict_ask",
  skip: "settings.upload_conflict_skip",
  replace: "settings.upload_conflict_replace",
  keepBoth: "settings.upload_conflict_keep_both",
} as const satisfies Record<UploadConflictMode, string>;

export function UploadConflictDropdown() {
  const { t } = useTranslation();
  const [mode, setModeState] = useState<UploadConflictMode>(
    getUploadConflictMode,
  );

  const options = UPLOAD_CONFLICT_MODES.map((value) => ({
    value,
    label: t(CONFLICT_LABEL_KEY[value]),
  }));

  return (
    <OptionDropdown
      ariaLabel={t("settings.upload_conflict_label")}
      value={mode}
      options={options}
      triggerClassName={CONFLICT_TRIGGER_CLASS}
      menuClassName={CONFLICT_MENU_CLASS}
      onChange={(value) => {
        const next = UPLOAD_CONFLICT_MODES.find(
          (candidate) => candidate === value,
        );
        if (next === undefined) return;
        setModeState(next);
        setUploadConflictMode(next);
      }}
    />
  );
}

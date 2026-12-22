import { useState } from "react";
import { useTranslation } from "react-i18next";

import { OptionDropdown } from "../../components/OptionDropdown";
import {
  UPLOAD_FAB_BEHAVIORS,
  loadUploadFabBehavior,
  saveUploadFabBehavior,
  saveUploadFabDismissed,
  type UploadFabBehavior,
} from "../../../utils/uploadFabPosition";

/**
 * Floating upload button behaviour picker. Mirrors `UploadConflictDropdown`:
 * the shipped `OptionDropdown` with the same trigger/menu classes and local
 * state only for re-render, while `uploadFabPosition` (localStorage) is the
 * source of truth. Picking any non-hidden mode also clears the persisted
 * footer-hide flag so the button is available again.
 */
const BEHAVIOR_TRIGGER_CLASS =
  "flex items-center gap-3 bg-gray-100 dark:bg-[#1f2024] text-gray-900 dark:text-white text-sm font-medium rounded-xl px-4 py-2.5 hover:bg-gray-200 dark:hover:bg-[#2a2b2f] transition-all duration-200 w-44 sm:w-52 justify-between focus:outline-none focus:ring-2 focus:ring-brand-primary/40 group";

const BEHAVIOR_MENU_CLASS =
  "absolute right-0 top-full mt-2 w-44 sm:w-52 bg-white dark:bg-[#2a2b2f] rounded-xl shadow-xl p-1 z-50 flex flex-col transform origin-top-right transition-all animate-in fade-in zoom-in-95 duration-200";

const BEHAVIOR_LABEL_KEY = {
  "fixed-left": "settings.upload_fab_behavior_left",
  "fixed-right": "settings.upload_fab_behavior_right",
  free: "settings.upload_fab_behavior_free",
  hidden: "settings.upload_fab_behavior_hidden",
} as const satisfies Record<UploadFabBehavior, string>;

export function UploadFabBehaviorDropdown() {
  const { t } = useTranslation();
  const [behavior, setBehaviorState] = useState<UploadFabBehavior>(
    loadUploadFabBehavior,
  );

  const options = UPLOAD_FAB_BEHAVIORS.map((value) => ({
    value,
    label: t(BEHAVIOR_LABEL_KEY[value]),
  }));

  return (
    <OptionDropdown
      ariaLabel={t("settings.upload_fab_behavior_label")}
      value={behavior}
      options={options}
      triggerClassName={BEHAVIOR_TRIGGER_CLASS}
      menuClassName={BEHAVIOR_MENU_CLASS}
      onChange={(value) => {
        const next = UPLOAD_FAB_BEHAVIORS.find(
          (candidate) => candidate === value,
        );
        if (next === undefined) return;
        setBehaviorState(next);
        saveUploadFabBehavior(next);
        if (next !== "hidden") saveUploadFabDismissed(false);
      }}
    />
  );
}

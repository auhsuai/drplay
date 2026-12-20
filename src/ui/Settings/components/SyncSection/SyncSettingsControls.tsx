import type { Dispatch, SetStateAction } from "react";
import type { TFunction } from "i18next";
import {
  ArrowLeftRight,
  RefreshCw,
} from "lucide-react";
import { OptionDropdown } from "../../../components/OptionDropdown";
import {
  SETTINGS_ROW_CLASS,
  SWITCH_TRACK_CLASS,
} from "../SettingsGroupHeader";
import type { AccountSyncState } from "../../../../hooks/useAccountSyncState";
import {
  setSyncCategoryEnabled,
  setSyncEnabled,
  setSyncMode,
} from "../../../../utils/sync/syncSettings";
import type { SyncCategory } from "../../../../utils/sync/syncSettings";
import {
  CATEGORY_ROWS,
  ICON_CLASS,
  LABEL_CLASS,
  NOTE_CLASS,
  PRIMARY_BUTTON_CLASS,
  SECONDARY_BUTTON_CLASS,
  TILE_CLASS,
} from "./constants";

interface SyncSettingsControlsProps {
  t: TFunction;
  enabled: boolean;
  setEnabledState: (enabled: boolean) => void;
  mode: "auto" | "manual";
  setModeState: (mode: "auto" | "manual") => void;
  categories: Record<SyncCategory, boolean>;
  setCategories: Dispatch<SetStateAction<Record<SyncCategory, boolean>>>;
  actionsDisabled: boolean;
  sync: Pick<AccountSyncState, "runNow" | "uploadNow" | "downloadNow">;
}

export function SyncSettingsControls({
  t,
  enabled,
  setEnabledState,
  mode,
  setModeState,
  categories,
  setCategories,
  actionsDisabled,
  sync,
}: SyncSettingsControlsProps): React.JSX.Element {
  return (
    <>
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
    </>
  );
}

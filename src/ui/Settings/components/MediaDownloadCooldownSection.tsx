import { useId, useState } from "react";
import { Clock } from "lucide-react";
import { useTranslation } from "react-i18next";

import { ConfirmDialog } from "../../components/ConfirmDialog";
import { OptionDropdown } from "../../components/OptionDropdown";
import { useHhpandaGateEnabled } from "../../../hooks/useHhpandaGateEnabled";
import { useMediaDownloadCooldownConfig } from "../../../hooks/useMediaDownloadCooldown";
import {
  MEDIA_DOWNLOAD_COOLDOWN_MODES,
  formatMediaDownloadCooldownInput,
  parseMediaDownloadCooldownInput,
  serializeMediaDownloadCooldown,
  setMediaDownloadCooldown,
  type MediaDownloadCooldownConfig,
  type MediaDownloadCooldownMode,
} from "../../../utils/mediaDownloadCooldown";
import {
  SETTINGS_GROUP_DESCRIPTION_CLASS,
  SETTINGS_GROUP_TITLE_CLASS,
  SETTINGS_ROW_CLASS,
} from "./SettingsGroupHeader";

/** Same 5-second reading guard the destructive sync wipe dialog uses. */
const COOLDOWN_WARNING_COUNTDOWN_SECONDS = 5;

const TILE_CLASS =
  "w-12 h-12 rounded-xl bg-brand-primary/10 flex items-center justify-center shrink-0";
const ICON_CLASS = "w-6 h-6 text-brand-text";
const LABEL_CLASS = "text-base font-semibold text-gray-900 dark:text-gray-100";
/** Same fill/radius family as the OptionDropdown trigger beside it. */
const INPUT_CLASS =
  "w-52 bg-gray-100 dark:bg-[#1f2024] text-gray-900 dark:text-white text-sm font-medium rounded-xl px-4 py-2.5 outline-none focus:ring-2 focus:ring-brand-primary/40 border border-transparent";

const MODE_LABEL_KEYS = {
  random: "settings.media_download_cooldown_random",
  custom: "settings.media_download_cooldown_custom",
  off: "settings.media_download_cooldown_off",
} as const satisfies Record<MediaDownloadCooldownMode, string>;

/**
 * HHPanda / SieuTamPhim cooldown setting: only rendered while the hidden gate
 * is on. The persisted preference is left untouched when the gate hides the
 * section, it only disappears from the UI.
 */
export function MediaDownloadCooldownSection(): React.JSX.Element | null {
  const { t } = useTranslation();
  const gateEnabled = useHhpandaGateEnabled();
  const persisted = useMediaDownloadCooldownConfig();
  const inputId = useId();
  const helperId = useId();
  const errorId = useId();

  const [mode, setMode] = useState<MediaDownloadCooldownMode>(persisted.mode);
  const [draft, setDraft] = useState(() =>
    formatMediaDownloadCooldownInput(persisted),
  );
  const [showInvalid, setShowInvalid] = useState(false);
  const [confirmOffOpen, setConfirmOffOpen] = useState(false);
  // Serialized value this component last wrote (or adopted). Adjusted during
  // render instead of in an effect, like ConfirmDialog's countdown reset.
  const [seenSerialized, setSeenSerialized] = useState(() =>
    serializeMediaDownloadCooldown(persisted),
  );
  const serialized = serializeMediaDownloadCooldown(persisted);
  if (seenSerialized !== serialized) {
    // A change from elsewhere (cloud sync / another window / another setter):
    // adopt it, but never reformat the field on this component's own writes.
    setSeenSerialized(serialized);
    setMode(persisted.mode);
    setDraft(formatMediaDownloadCooldownInput(persisted));
    setShowInvalid(false);
    setConfirmOffOpen(false);
  }

  const [seenGateEnabled, setSeenGateEnabled] = useState(gateEnabled);
  if (seenGateEnabled !== gateEnabled) {
    setSeenGateEnabled(gateEnabled);
    if (!gateEnabled) setConfirmOffOpen(false);
  }

  if (!gateEnabled) return null;

  const save = (config: MediaDownloadCooldownConfig): void => {
    setSeenSerialized(serializeMediaDownloadCooldown(config));
    setMediaDownloadCooldown(config);
  };

  const handleModeChange = (value: string): void => {
    const next = MEDIA_DOWNLOAD_COOLDOWN_MODES.find(
      (candidate) => candidate === value,
    );
    if (next === undefined || next === mode) return;
    if (next === "off") {
      // Ask for confirmation before turning the protective delay off.
      setConfirmOffOpen(true);
      return;
    }
    setShowInvalid(false);
    if (next === "random") {
      setMode("random");
      setDraft("");
      save({ mode: "random" });
      return;
    }
    setMode("custom");
    setDraft(
      persisted.mode === "custom"
        ? formatMediaDownloadCooldownInput(persisted)
        : "",
    );
  };

  const handleDraftChange = (value: string): void => {
    setDraft(value);
    const parsed = parseMediaDownloadCooldownInput(value);
    if (parsed === null) {
      setShowInvalid(true);
      return;
    }
    setShowInvalid(false);
    setMode("custom");
    save(parsed);
  };

  const handleConfirmOff = (): void => {
    setConfirmOffOpen(false);
    setShowInvalid(false);
    setMode("off");
    setDraft("");
    save({ mode: "off" });
  };

  const options = MEDIA_DOWNLOAD_COOLDOWN_MODES.map((value) => ({
    value,
    label: t(MODE_LABEL_KEYS[value]),
  }));

  return (
    <div
      data-testid="media-download-cooldown-section"
      className="flex flex-col gap-3"
    >
      <div className="flex flex-col gap-1 px-3">
        <h3 className={SETTINGS_GROUP_TITLE_CLASS}>
          {t("settings.media_download_cooldown_section")}
        </h3>
        <p className={SETTINGS_GROUP_DESCRIPTION_CLASS}>
          {t("settings.media_download_cooldown_desc")}
        </p>
      </div>

      <div className={SETTINGS_ROW_CLASS}>
        <div className="flex items-center gap-4 min-w-0">
          <div className={TILE_CLASS}>
            <Clock aria-hidden="true" className={ICON_CLASS} />
          </div>
          <p className={LABEL_CLASS}>
            {t("settings.media_download_cooldown_label")}
          </p>
        </div>
        <div className="shrink-0">
          <OptionDropdown
            ariaLabel={t("settings.media_download_cooldown_label")}
            value={mode}
            options={options}
            onChange={handleModeChange}
          />
        </div>
      </div>

      {mode === "custom" ? (
        <div className="px-3 flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-4">
            <label
              htmlFor={inputId}
              className="text-sm font-medium text-gray-700 dark:text-gray-300"
            >
              {t("settings.media_download_cooldown_input_label")}
            </label>
            <input
              id={inputId}
              data-testid="media-download-cooldown-input"
              type="text"
              inputMode="decimal"
              autoComplete="off"
              spellCheck={false}
              value={draft}
              placeholder={t("settings.media_download_cooldown_placeholder")}
              aria-invalid={showInvalid ? "true" : "false"}
              aria-describedby={
                showInvalid ? `${helperId} ${errorId}` : helperId
              }
              onChange={(event) => {
                handleDraftChange(event.target.value);
              }}
              className={INPUT_CLASS}
            />
          </div>
          <p
            id={helperId}
            className="text-xs text-gray-500 dark:text-gray-400"
          >
            {t("settings.media_download_cooldown_helper")}
          </p>
          {showInvalid ? (
            <p
              id={errorId}
              data-testid="media-download-cooldown-error"
              role="alert"
              className="text-xs text-red-500"
            >
              {t("settings.media_download_cooldown_invalid")}
            </p>
          ) : null}
        </div>
      ) : null}

      <ConfirmDialog
        isOpen={confirmOffOpen}
        title={t("settings.media_download_cooldown_warning_title")}
        body={t("settings.media_download_cooldown_warning_body")}
        confirmLabel={t("settings.media_download_cooldown_warning_confirm")}
        cancelLabel={t("settings.media_download_cooldown_warning_cancel")}
        isOperating={false}
        countdownSeconds={COOLDOWN_WARNING_COUNTDOWN_SECONDS}
        countdownOnlyBlocksConfirm
        confirmVariant="primary"
        onClose={() => {
          setConfirmOffOpen(false);
        }}
        onConfirm={handleConfirmOff}
      />
    </div>
  );
}

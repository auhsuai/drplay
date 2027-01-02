import { useState } from "react";
import { Gauge } from "lucide-react";
import { useTranslation } from "react-i18next";

import { ConfirmDialog } from "../../components/ConfirmDialog";
import { OptionDropdown } from "../../components/OptionDropdown";
import { useHhpandaGateEnabled } from "../../../hooks/useHhpandaGateEnabled";
import { useMediaDownloadSpeed } from "../../../hooks/useMediaDownloadSpeed";
import {
  MEDIA_DOWNLOAD_SPEEDS,
  serializeMediaDownloadSpeed,
  setMediaDownloadSpeed,
  type MediaDownloadSpeed,
} from "../../../utils/mediaDownloadSpeed";
import {
  SETTINGS_GROUP_DESCRIPTION_CLASS,
  SETTINGS_GROUP_TITLE_CLASS,
  SETTINGS_ROW_CLASS,
} from "./SettingsGroupHeader";

const TILE_CLASS =
  "w-12 h-12 rounded-xl bg-brand-primary/10 flex items-center justify-center shrink-0";
const ICON_CLASS = "w-6 h-6 text-brand-text";
const LABEL_CLASS = "text-base font-semibold text-gray-900 dark:text-gray-100";

const SPEED_LABEL_KEYS = {
  slow: "settings.media_download_speed_slow",
  medium: "settings.media_download_speed_medium",
  fast: "settings.media_download_speed_fast",
} as const satisfies Record<MediaDownloadSpeed, string>;

/**
 * HHPanda / SieuTamPhim / Rophim download speed setting: only rendered while
 * the hidden gate is on. The persisted preference is left untouched when the
 * gate hides the section, it only disappears from the UI. Choosing "Nhanh"
 * requires confirming the CDN/IP-ban risk first; cancel keeps the old value.
 */
export function MediaDownloadSpeedSection(): React.JSX.Element | null {
  const { t } = useTranslation();
  const gateEnabled = useHhpandaGateEnabled();
  const persisted = useMediaDownloadSpeed();

  const [confirmFastOpen, setConfirmFastOpen] = useState(false);
  // Serialized value this component last wrote (or adopted). Adjusted during
  // render instead of in an effect, like ConfirmDialog's countdown reset.
  const [seenSerialized, setSeenSerialized] = useState(() =>
    serializeMediaDownloadSpeed(persisted),
  );
  const serialized = serializeMediaDownloadSpeed(persisted);
  if (seenSerialized !== serialized) {
    // A change from elsewhere (cloud sync / another window / another setter):
    // adopt it and drop any pending confirmation for the superseded state.
    setSeenSerialized(serialized);
    setConfirmFastOpen(false);
  }

  const [seenGateEnabled, setSeenGateEnabled] = useState(gateEnabled);
  if (seenGateEnabled !== gateEnabled) {
    setSeenGateEnabled(gateEnabled);
    if (!gateEnabled) setConfirmFastOpen(false);
  }

  if (!gateEnabled) return null;

  const save = (speed: MediaDownloadSpeed): void => {
    setSeenSerialized(serializeMediaDownloadSpeed(speed));
    setMediaDownloadSpeed(speed);
  };

  const handleSpeedChange = (value: string): void => {
    const next = MEDIA_DOWNLOAD_SPEEDS.find((candidate) => candidate === value);
    if (next === undefined || next === persisted) return;
    if (next === "fast") {
      // Ask for confirmation before removing all pacing limits.
      setConfirmFastOpen(true);
      return;
    }
    save(next);
  };

  const handleConfirmFast = (): void => {
    setConfirmFastOpen(false);
    save("fast");
  };

  const options = MEDIA_DOWNLOAD_SPEEDS.map((value) => ({
    value,
    label: t(SPEED_LABEL_KEYS[value]),
  }));

  return (
    <div
      data-testid="media-download-speed-section"
      className="flex flex-col gap-3"
    >
      <div className="flex flex-col gap-1 px-3">
        <h3 className={SETTINGS_GROUP_TITLE_CLASS}>
          {t("settings.media_download_speed_section")}
        </h3>
        <p className={SETTINGS_GROUP_DESCRIPTION_CLASS}>
          {t("settings.media_download_speed_desc")}
        </p>
      </div>

      <div className={SETTINGS_ROW_CLASS}>
        <div className="flex items-center gap-4 min-w-0">
          <div className={TILE_CLASS}>
            <Gauge aria-hidden="true" className={ICON_CLASS} />
          </div>
          <p className={LABEL_CLASS}>
            {t("settings.media_download_speed_label")}
          </p>
        </div>
        <div className="shrink-0">
          <OptionDropdown
            ariaLabel={t("settings.media_download_speed_label")}
            value={persisted}
            options={options}
            onChange={handleSpeedChange}
          />
        </div>
      </div>

      <ConfirmDialog
        isOpen={confirmFastOpen}
        title={t("settings.media_download_speed_fast_warning_title")}
        body={t("settings.media_download_speed_fast_warning_body")}
        confirmLabel={t("settings.media_download_speed_fast_warning_confirm")}
        cancelLabel={t("settings.media_download_speed_fast_warning_cancel")}
        isOperating={false}
        onClose={() => {
          setConfirmFastOpen(false);
        }}
        onConfirm={handleConfirmFast}
      />
    </div>
  );
}

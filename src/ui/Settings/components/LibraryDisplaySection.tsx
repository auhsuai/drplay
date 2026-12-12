import { CalendarDays, PlayCircle } from "lucide-react";
import { useTranslation } from "react-i18next";

import {
  useDateColumnVisible,
  useResumePlaybackEnabled,
} from "../../../hooks/useDisplaySettings";
import {
  setDateColumnVisible,
  setResumePlaybackEnabled,
} from "../../../utils/displaySettings";
import type { DateColumnPosition } from "../../../utils/displaySettings";

const ROW_CLASS = "flex items-center justify-between pt-4 pb-6";
const TILE_CLASS =
  "w-12 h-12 rounded-xl bg-brand-primary/10 flex items-center justify-center shrink-0";
const ICON_CLASS = "w-6 h-6 text-brand-text";
const LABEL_CLASS = "text-base font-semibold text-gray-900 dark:text-gray-100";
/** The settings page's switch geometry, copied from the Preferences toggles. */
const SWITCH_CLASS =
  "w-11 h-6 bg-gray-200 dark:bg-[#2A2A2A] peer-focus-visible:ring-2 peer-focus-visible:ring-brand-primary/40 rounded-full peer peer-checked:after:translate-x-full rtl:peer-checked:after:-translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:start-[2px] after:bg-white after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-brand-primary";

interface ToggleRowProps {
  label: string;
  icon: React.ReactNode;
  checked: boolean;
  onChange: (checked: boolean) => void;
}

/**
 * One labelled switch row. The visible label lives in the `sr-only` span so the
 * checkbox's accessible name is the translated row label and the switch can be
 * found by role + name in tests.
 */
function ToggleRow({ label, icon, checked, onChange }: ToggleRowProps) {
  return (
    <div className={ROW_CLASS}>
      <div className="flex items-center gap-4">
        <div className={TILE_CLASS}>{icon}</div>
        <div>
          <p className={LABEL_CLASS}>{label}</p>
        </div>
      </div>
      <label className="relative inline-flex items-center cursor-pointer">
        <span className="sr-only">{label}</span>
        <input
          type="checkbox"
          checked={checked}
          onChange={(e) => {
            onChange(e.target.checked);
          }}
          className="sr-only peer"
        />
        <div className={SWITCH_CLASS}></div>
      </label>
    </div>
  );
}

/**
 * The Settings section for how the library views render: one row for resuming
 * playback, then one row per date column.
 *
 * Each row reads its value through the `useDisplaySettings` hooks and writes
 * straight through the setters — no local copy, so the toggle and every open
 * view always agree.
 *
 * There is deliberately NO toggle for Liked Songs: that view has no date column
 * (only #, title, artist and actions), so a switch for it would control nothing.
 */
export function LibraryDisplaySection() {
  const { t } = useTranslation();

  const resumeOnPlay = useResumePlaybackEnabled();
  const recentFiles = useDateColumnVisible("recentFiles");
  const recentlyAdded = useDateColumnVisible("recentlyAdded");
  const myDrive = useDateColumnVisible("myDrive");

  const dateColumnRow = (
    position: DateColumnPosition,
    label: string,
    checked: boolean,
  ) => (
    <ToggleRow
      key={position}
      label={label}
      icon={<CalendarDays aria-hidden="true" className={ICON_CLASS} />}
      checked={checked}
      onChange={(next) => {
        setDateColumnVisible(position, next);
      }}
    />
  );

  return (
    <div data-testid="library-display-section" className="flex flex-col gap-2">
      <h2 className="text-sm font-bold text-brand-text uppercase tracking-wider mb-2">
        {t("settings.library_display")}
      </h2>

      <ToggleRow
        label={t("settings.resume_on_play")}
        icon={<PlayCircle aria-hidden="true" className={ICON_CLASS} />}
        checked={resumeOnPlay}
        onChange={setResumePlaybackEnabled}
      />

      {dateColumnRow(
        "recentFiles",
        t("settings.show_date_recent_files"),
        recentFiles,
      )}
      {dateColumnRow(
        "recentlyAdded",
        t("settings.show_date_recently_added"),
        recentlyAdded,
      )}
      {dateColumnRow("myDrive", t("settings.show_date_my_drive"), myDrive)}
    </div>
  );
}

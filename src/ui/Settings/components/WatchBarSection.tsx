import { useTranslation } from "react-i18next";
import {
  useWatchBarLocationVisible,
  useWatchBarMediaVisible,
} from "../../../hooks/useDisplaySettings";
import {
  setWatchBarLocationVisible,
  setWatchBarMediaVisible,
} from "../../../utils/displaySettings";
import type {
  WatchBarLocation,
  WatchBarMedia,
} from "../../../utils/displaySettings";

/**
 * The Settings section for the six "already watched" progress-bar switches.
 *
 * ## Why one section instead of six rows
 *
 * The six preferences answer ONE question — "where does the watched bar
 * appear?" — so they are a 2x1 media grid plus a 4-cell location grid rather
 * than six full-width Settings rows. The layout is the one `SkipSegmentsSection`
 * already uses for its category grid (dot + name + control, hairline between
 * columns), so the two multi-control panels in Settings read as one family.
 *
 * ## Why storage is read through the hooks
 *
 * `useWatchBarMediaVisible` / `useWatchBarLocationVisible` re-read on every
 * display-settings change (same window through the setters' custom event, other
 * windows through `storage`), so the switches stay in step with a library view
 * that is already open. A local copy here would be a second source of truth.
 *
 * Nothing in this section decides how the bar is PAINTED: the card itself reads
 * the same preferences when it renders (Slice 3). These switches only persist
 * the user's choice.
 */

const SECTION_TITLE_KEY = "settings.song_card";
const SECTION_DESCRIPTION_KEY = "settings.song_card_desc";

/**
 * Media cells: one switch per media kind, two per row. The brand dot says "this
 * is the same watched bar", independently of where it is painted.
 */
const MEDIA_CELLS = [
  {
    media: "audio",
    labelKey: "settings.watch_bar_audio",
    testId: "watch-bar-media-audio",
  },
  {
    media: "video",
    labelKey: "settings.watch_bar_video",
    testId: "watch-bar-media-video",
  },
] as const satisfies ReadonlyArray<{
  media: WatchBarMedia;
  labelKey: string;
  testId: string;
}>;

/**
 * Location cells: one switch per view that paints the bar. Four cells over three
 * columns deliberately leave the last row with a single cell — the views are
 * listed in navigation order (recent → added → drive → liked), not sorted into a
 * balanced shape.
 */
const LOCATION_CELLS = [
  {
    location: "recentFiles",
    labelKey: "settings.watch_bar_recent_files",
    testId: "watch-bar-location-recent-files",
  },
  {
    location: "recentlyAdded",
    labelKey: "settings.watch_bar_recently_added",
    testId: "watch-bar-location-recently-added",
  },
  {
    location: "myDrive",
    labelKey: "settings.watch_bar_my_drive",
    testId: "watch-bar-location-my-drive",
  },
  {
    location: "liked",
    labelKey: "settings.watch_bar_liked",
    testId: "watch-bar-location-liked",
  },
] as const satisfies ReadonlyArray<{
  location: WatchBarLocation;
  labelKey: string;
  testId: string;
}>;

const MEDIA_GRID_CLASS = "grid grid-cols-2 max-w-[620px]";
const LOCATION_GRID_CLASS = "grid grid-cols-3 max-w-[620px]";

/** One cell: dot + name + control, with breathing room before the hairline. */
const CELL_CLASS = "flex items-center gap-2 min-w-0 py-1.5 pr-[18px]";

/**
 * Column hairline, dropped on the LAST column so a grid cannot have a trailing
 * rule. Same `#2f3036` dark token as the skip-segments grid. The decision is
 * index-based (not `:nth-child`) so every class stays a literal Tailwind sees.
 */
const DIVIDER_CLASS =
  "border-r border-gray-200 dark:border-[#2f3036] mr-[18px]";

/** Media cells are the bar itself; location cells are only places. */
const MEDIA_DOT_CLASS = "bg-brand-primary";
const LOCATION_DOT_CLASS = "bg-gray-400 dark:bg-gray-500";

/** Columns per row in the location grid; the divider rule keys off this. */
const LOCATION_COLUMNS = 3;

/**
 * The switch, copied verbatim from the shipped Settings rows (minimize to tray /
 * metadata fetch): one `sr-only` checkbox plus a pill track. The accessible name
 * is the cell's own label, so every switch is announced with the place it
 * controls instead of six identical "toggle" names.
 */
function WatchBarSwitch({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <label className="relative inline-flex items-center cursor-pointer shrink-0">
      <span className="sr-only">{label}</span>
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => {
          onChange(e.target.checked);
        }}
        className="sr-only peer"
      />
      <div className="w-11 h-6 bg-gray-200 dark:bg-[#2A2A2A] peer-focus-visible:ring-2 peer-focus-visible:ring-brand-primary/40 rounded-full peer peer-checked:after:translate-x-full rtl:peer-checked:after:-translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:start-[2px] after:bg-white after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-brand-primary"></div>
    </label>
  );
}

/** One media cell: the hook owns the value, the setter writes storage. */
function MediaCell(props: (typeof MEDIA_CELLS)[number] & { divider: boolean }) {
  const { t } = useTranslation();
  const visible = useWatchBarMediaVisible(props.media);
  return (
    <div
      data-testid={props.testId}
      className={`${CELL_CLASS} ${props.divider ? DIVIDER_CLASS : ""}`}
    >
      <span
        aria-hidden="true"
        className={`w-3 h-3 rounded-full shrink-0 ${MEDIA_DOT_CLASS}`}
      />
      <span className="flex-1 min-w-0 truncate text-sm font-medium text-gray-700 dark:text-gray-300">
        {t(props.labelKey)}
      </span>
      <WatchBarSwitch
        label={t(props.labelKey)}
        checked={visible}
        onChange={(next) => {
          setWatchBarMediaVisible(props.media, next);
        }}
      />
    </div>
  );
}

/** One location cell: same shape, grey dot (a place, not the bar itself). */
function LocationCell(
  props: (typeof LOCATION_CELLS)[number] & { divider: boolean },
) {
  const { t } = useTranslation();
  const visible = useWatchBarLocationVisible(props.location);
  return (
    <div
      data-testid={props.testId}
      className={`${CELL_CLASS} ${props.divider ? DIVIDER_CLASS : ""}`}
    >
      <span
        aria-hidden="true"
        className={`w-3 h-3 rounded-full shrink-0 ${LOCATION_DOT_CLASS}`}
      />
      <span className="flex-1 min-w-0 truncate text-sm font-medium text-gray-700 dark:text-gray-300">
        {t(props.labelKey)}
      </span>
      <WatchBarSwitch
        label={t(props.labelKey)}
        checked={visible}
        onChange={(next) => {
          setWatchBarLocationVisible(props.location, next);
        }}
      />
    </div>
  );
}

export function WatchBarSection() {
  const { t } = useTranslation();

  return (
    <div className="flex flex-col gap-2">
      <h2 className="text-sm font-bold text-brand-text uppercase tracking-wider mb-2">
        {t(SECTION_TITLE_KEY)}
      </h2>
      <p className="text-sm text-gray-500 dark:text-gray-400 mb-2">
        {t(SECTION_DESCRIPTION_KEY)}
      </p>

      <div data-testid="watch-bar-media-grid" className={MEDIA_GRID_CLASS}>
        {MEDIA_CELLS.map((cell, index) => (
          <MediaCell
            key={cell.media}
            {...cell}
            // Two columns: only the first cell is followed by a column.
            divider={index % 2 === 0}
          />
        ))}
      </div>

      <div
        data-testid="watch-bar-location-grid"
        className={LOCATION_GRID_CLASS}
      >
        {LOCATION_CELLS.map((cell, index) => (
          <LocationCell
            key={cell.location}
            {...cell}
            // Four cells over three columns: 0 and 1 have a column to their
            // right, 2 is the last column, 3 stands alone on the second row.
            divider={
              index < LOCATION_CELLS.length - 1 &&
              index % LOCATION_COLUMNS !== LOCATION_COLUMNS - 1
            }
          />
        ))}
      </div>
    </div>
  );
}

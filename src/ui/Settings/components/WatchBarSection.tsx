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
import {
  SETTINGS_GROUP_CLASS,
  SettingsGroupHeader,
} from "./SettingsGroupHeader";
import {
  CATEGORY_CELL_CLASS,
  CATEGORY_DIVIDER_CLASS,
  CATEGORY_GRID_BASE_CLASS,
  GRID_COLUMNS,
} from "./SkipSegmentsSection";

/**
 * The Settings section for the six "already watched" progress-bar switches.
 *
 * ## Why one section instead of six rows
 *
 * The six preferences answer ONE question — "where does the watched bar
 * appear?" — so they are two sub-groups: the media kinds the bar applies to
 * (audio / video) and the four places the bar is painted. Each sub-group is one
 * 3-column grid, and BOTH grids use the same template the skip-segments panel
 * draws its categories with, so the song card's matrix and the skip matrix read
 * as one component instead of two homespun layouts.
 *
 * ## Why the labels are the app's own navigation names
 *
 * The switches used to be labelled "Watched bar in Recent Files", which had to
 * be cut with an ellipsis inside both a three-column grid and a 620px max
 * width. The section heading already says "Song card" and its description
 * already says the bar is what is being configured, so each label only needs
 * the media kind or the place — and those names already exist for the sidebar,
 * the Home headings and the media-info dialog. Reusing them keeps one name per
 * place across the whole app, and the sub-group label plus each switch's
 * `sr-only` name preserve the meaning for screen readers.
 *
 * ## Why no status dots
 *
 * The old grid put a brand dot on media cells and a grey dot on location cells,
 * which read as a state ("on / off") next to a real switch and disagreed with
 * the switch's own colour. The dot carried no second information: the two-grid
 * split plus the sub-group labels already say what a cell is, so the dots are
 * gone and the only colour in a cell is the switch that owns it.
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
 * Sub-group labels. The ids are stable because `aria-labelledby` points at
 * them; the visible label is the group's only name, so a screen reader
 * announces "Media types, group" before the two switches it contains.
 */
const MEDIA_GROUP_LABEL_KEY = "settings.watch_bar_media_group";
const LOCATION_GROUP_LABEL_KEY = "settings.watch_bar_location_group";
const MEDIA_GROUP_LABEL_ID = "watch-bar-media-group-label";
const LOCATION_GROUP_LABEL_ID = "watch-bar-location-group-label";

/**
 * Media cells: one switch per media kind. Both labels are the app's existing
 * names for the two kinds (`player.media_info.audio` / `video`).
 */
const MEDIA_CELLS = [
  {
    media: "audio",
    labelKey: "player.media_info.audio",
    testId: "watch-bar-media-audio",
  },
  {
    media: "video",
    labelKey: "player.media_info.video",
    testId: "watch-bar-media-video",
  },
] as const satisfies ReadonlyArray<{
  media: WatchBarMedia;
  labelKey: string;
  testId: string;
}>;

/**
 * Location cells: one switch per view that paints the bar, in navigation order
 * (recent → added → drive → liked). The labels are the navigation names already
 * used by the sidebar and the Home headings.
 */
const LOCATION_CELLS = [
  {
    location: "recentFiles",
    labelKey: "home.recent_files",
    testId: "watch-bar-location-recent-files",
  },
  {
    location: "recentlyAdded",
    labelKey: "home.recently_added",
    testId: "watch-bar-location-recently-added",
  },
  {
    location: "myDrive",
    labelKey: "drive.my_drive",
    testId: "watch-bar-location-my-drive",
  },
  {
    location: "liked",
    labelKey: "liked_songs.title",
    testId: "watch-bar-location-liked",
  },
] as const satisfies ReadonlyArray<{
  location: WatchBarLocation;
  labelKey: string;
  testId: string;
}>;

/**
 * Both grids share ONE template: the skip-segments category grid.
 *
 * The six preferences are the same KIND of matrix the "Skip these categories"
 * panel already draws (a fixed 3-column grid with column hairlines), so the
 * columns, the 620px max width, the zero horizontal gap, the cell box and the
 * divider all come from that section's exported tokens instead of being retyped
 * here — one source of truth for the look.
 *
 * The indent is the only thing that is NOT copied: Skip indents by `pl-24`
 * because its cells sit under a 48px tile (8 + 48 + 16 = 24 units). This
 * section has no tile, and its sub-group labels start at the page's `px-3`
 * inset, so `pl-3` (12px) is the equivalent "flush with the label" indent. Using
 * `pl-24` here would leave the first column floating 96px from its own label.
 *
 * The media group only has two items: they occupy columns 1-2 and the third
 * column stays empty but keeps its width, so a media cell and the location cell
 * below it start on the same axis.
 */
const GRID_CLASS = `${CATEGORY_GRID_BASE_CLASS} pl-3`;

/** A sub-group: its label, then the grid it names. */
const SUB_GROUP_CLASS = "flex flex-col gap-2";
const SUB_GROUP_LABEL_CLASS =
  "px-3 text-sm font-semibold text-gray-900 dark:text-gray-100";

/**
 * The switch, copied verbatim from the shipped Settings rows (minimize to tray /
 * metadata fetch): one `sr-only` checkbox plus a pill track. The accessible name
 * is the cell's own short label, so every switch is announced with the place it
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

/**
 * One cell: the Skip-segments cell box (label, switch, breathing room before the
 * hairline) with the divider on every column but the last — the same index-based
 * rule that panel uses.
 *
 * The switch is NOT pushed to the far edge: the label keeps its natural width and
 * the switch follows it, so a row reads "Audio  [switch]" instead of leaving a
 * gap the width of the cell. That gap was what the old shared Settings row
 * (`justify-between px-3`) produced.
 */
function WatchBarCell({
  testId,
  label,
  checked,
  onChange,
  index,
}: {
  testId: string;
  label: string;
  checked: boolean;
  onChange: (next: boolean) => void;
  index: number;
}) {
  const isLastColumn = index % GRID_COLUMNS === GRID_COLUMNS - 1;
  return (
    <div
      data-testid={testId}
      className={`${CATEGORY_CELL_CLASS} ${
        isLastColumn ? "" : CATEGORY_DIVIDER_CLASS
      }`}
    >
      <span className="whitespace-nowrap text-sm font-medium text-gray-900 dark:text-gray-100">
        {label}
      </span>
      <WatchBarSwitch label={label} checked={checked} onChange={onChange} />
    </div>
  );
}

/** One media cell: the hook owns the value, the setter writes storage. */
function MediaCell(props: (typeof MEDIA_CELLS)[number] & { index: number }) {
  const { t } = useTranslation();
  const visible = useWatchBarMediaVisible(props.media);
  return (
    <WatchBarCell
      testId={props.testId}
      index={props.index}
      label={t(props.labelKey)}
      checked={visible}
      onChange={(next) => {
        setWatchBarMediaVisible(props.media, next);
      }}
    />
  );
}

/** One location cell: same shape, different preference. */
function LocationCell(
  props: (typeof LOCATION_CELLS)[number] & { index: number },
) {
  const { t } = useTranslation();
  const visible = useWatchBarLocationVisible(props.location);
  return (
    <WatchBarCell
      testId={props.testId}
      index={props.index}
      label={t(props.labelKey)}
      checked={visible}
      onChange={(next) => {
        setWatchBarLocationVisible(props.location, next);
      }}
    />
  );
}

export function WatchBarSection() {
  const { t } = useTranslation();

  return (
    <div className={SETTINGS_GROUP_CLASS}>
      <SettingsGroupHeader
        title={t(SECTION_TITLE_KEY)}
        description={t(SECTION_DESCRIPTION_KEY)}
      />

      <div
        role="group"
        aria-labelledby={MEDIA_GROUP_LABEL_ID}
        className={SUB_GROUP_CLASS}
      >
        <p id={MEDIA_GROUP_LABEL_ID} className={SUB_GROUP_LABEL_CLASS}>
          {t(MEDIA_GROUP_LABEL_KEY)}
        </p>
        <div data-testid="watch-bar-media-grid" className={GRID_CLASS}>
          {MEDIA_CELLS.map((cell, index) => (
            <MediaCell key={cell.media} index={index} {...cell} />
          ))}
        </div>
      </div>

      <div
        role="group"
        aria-labelledby={LOCATION_GROUP_LABEL_ID}
        className={SUB_GROUP_CLASS}
      >
        <p id={LOCATION_GROUP_LABEL_ID} className={SUB_GROUP_LABEL_CLASS}>
          {t(LOCATION_GROUP_LABEL_KEY)}
        </p>
        <div data-testid="watch-bar-location-grid" className={GRID_CLASS}>
          {LOCATION_CELLS.map((cell, index) => (
            <LocationCell key={cell.location} index={index} {...cell} />
          ))}
        </div>
      </div>
    </div>
  );
}

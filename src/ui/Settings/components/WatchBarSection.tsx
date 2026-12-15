import { useState } from "react";
import { useTranslation } from "react-i18next";
import {
  ChevronDown,
  Clock,
  HardDrive,
  Heart,
  History,
  ListMusic,
  Music,
  Video,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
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
  SETTINGS_GROUP_DESCRIPTION_CLASS,
  SETTINGS_GROUP_TITLE_CLASS,
  SWITCH_TRACK_CLASS,
} from "./SettingsGroupHeader";
import {
  CATEGORY_CELL_CLASS,
  CATEGORY_DIVIDER_CLASS,
} from "./SkipSegmentsSection";

/**
 * The Settings section for the six "already watched" progress-bar switches.
 *
 * ## Why one section instead of six rows
 *
 * The six preferences answer ONE question — "where does the watched bar
 * appear?" — so they are two sub-groups: the media kinds the bar applies to
 * (audio / video) and the four places the bar is painted. Each sub-group is a
 * two-column grid of Skip-style icon-tile rows, mirroring the Skip-segments
 * category grid (2 columns, 620px max width, index-based column hairlines).
 *
 * ## Why one disclosure like Skip segments
 *
 * The section starts collapsed (`useState(false)`), behind the same header
 * button + `ChevronDown` mechanism as `SkipSegmentsSection`. The open state is
 * component-local and never written to storage. The panel keeps its `id` even
 * while closed so `aria-controls` never dangles; the guide classes and child
 * grids only render while open.
 *
 * ## Skip-segments tree shape
 *
 * The section header carries the same 48px tinted icon tile as the Skip-
 * segments section, and everything below sits on the Settings tree guide
 * (`ml-9`, i.e. under the tile centre at 12 + 24 = 36px). The guide is 2px
 * thick. Each item uses the Skip cell box and
 * the Skip 48px rounded icon tile; there is intentionally NO bordered card box
 * around an item. The label is full (never truncated), and its restored
 * `text-gray-900` / `dark:text-gray-100` colours stay unchanged.
 *
 * ## Why the labels are the app's own navigation names
 *
 * The switches used to be labelled "Watched bar in Recent Files", which had to
 * be cut with an ellipsis inside both a narrow grid and a 620px max width. The
 * section heading already says "Song card" and its description already says the
 * bar is what is being configured, so each label only needs the media kind or
 * the place — and those names already exist for the sidebar, the Home headings
 * and the media-info dialog. Reusing them keeps one name per place across the
 * whole app, and the sub-group label preserves the meaning for screen readers.
 *
 * ## Why every item is a native label
 *
 * The icon tile, visible label and switch share one `<label>` wrapping the real
 * checkbox, so the whole row is a single click target and the checkbox keeps
 * native keyboard behaviour (Tab + Space). Like a Skip-segments category whose
 * action is Off, the tile and label keep their treatment when the switch is
 * off; the switch track itself carries the on/off state.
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

const SECTION_ID = "watch-bar-section";
const SECTION_PANEL_ID = "watch-bar-section-panel";
const SECTION_TOGGLE_TESTID = "watch-bar-section-toggle";
const SECTION_CHEVRON_TESTID = "watch-bar-section-chevron";
const SECTION_PANEL_TESTID = "watch-bar-section-panel";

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
 * Media rows: one switch per media kind. Both labels are the app's existing
 * names for the two kinds (`player.media_info.audio` / `video`).
 */
const MEDIA_CELLS = [
  {
    media: "audio",
    labelKey: "player.media_info.audio",
    testId: "watch-bar-media-audio",
    icon: Music,
  },
  {
    media: "video",
    labelKey: "player.media_info.video",
    testId: "watch-bar-media-video",
    icon: Video,
  },
] as const satisfies ReadonlyArray<{
  media: WatchBarMedia;
  labelKey: string;
  testId: string;
  icon: LucideIcon;
}>;

/**
 * Location rows: one switch per view that paints the bar, in navigation order
 * (recent → added → drive → liked). The labels are the navigation names already
 * used by the sidebar and the Home headings.
 */
const LOCATION_CELLS = [
  {
    location: "recentFiles",
    labelKey: "home.recent_files",
    testId: "watch-bar-location-recent-files",
    icon: History,
  },
  {
    location: "recentlyAdded",
    labelKey: "home.recently_added",
    testId: "watch-bar-location-recently-added",
    icon: Clock,
  },
  {
    location: "myDrive",
    labelKey: "drive.my_drive",
    testId: "watch-bar-location-my-drive",
    icon: HardDrive,
  },
  {
    location: "liked",
    labelKey: "liked_songs.title",
    testId: "watch-bar-location-liked",
    icon: Heart,
  },
] as const satisfies ReadonlyArray<{
  location: WatchBarLocation;
  labelKey: string;
  testId: string;
  icon: LucideIcon;
}>;

/** Skip's 48px tinted icon tile and 24px brand icon, reused verbatim. */
const TILE_CLASS =
  "w-12 h-12 rounded-xl bg-brand-primary/10 flex items-center justify-center shrink-0";
const ICON_CLASS = "w-6 h-6 text-brand-text";

/** The section header row uses the same 12px inset as every Settings row. */
const HEADER_ROW_CLASS = "flex items-center gap-4 px-3";
const HEADER_TEXT_CLASS = "flex flex-col gap-1";

/**
 * Disclosure button + chevron classes copied from `SkipSegmentsSection`'s
 * section toggle, so both sections collapse with the same focus ring, hover
 * colour and 180-degree rotation.
 */
const SECTION_TOGGLE_CLASS =
  "flex flex-1 items-center justify-between gap-4 text-left rounded-xl transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary/40 group min-w-0";
const SECTION_CHEVRON_CLASS =
  "w-5 h-5 shrink-0 p-0.5 text-gray-400 group-hover:text-brand-text transition-transform duration-200";

/** Closed panel: only the empty container that `aria-controls` points at. */
const PANEL_CLASS = "flex flex-col gap-2";

/**
 * Skip-segments tree guide: a 2px vertical rail at `ml-9` (12px row inset +
 * 24px half-tile = the header tile's centre) with the same dark hairline token
 * as SkipSegmentsSection / ShortcutsSection. Children start at `pl-2`.
 */
const GUIDE_CLASS = `${PANEL_CLASS} ml-9 border-l-2 border-gray-200 pl-2 dark:border-[#2f3036]`;

/**
 * Both grids share the Skip-segments 2-column template: two columns, zero
 * horizontal gap and the 620px max width. `pl-8` indents the child tiles one
 * step inside the sub-group label, matching Skip's `CHILD_ROW_CLASS` indent
 * (`pl-8`) so the media and location columns line up. The cell box and its
 * index-based column hairline come from SkipSegmentsSection exports, so the two
 * grids cannot drift apart.
 */
const GRID_CLASS = "grid grid-cols-2 gap-x-0 max-w-[620px] pl-8";

/** Columns per row in this section's grid; the divider rule keys off this. */
const GRID_COLUMNS = 2;

/** A sub-group: its label, then the grid it names. */
const SUB_GROUP_CLASS = "flex flex-col gap-2";
const SUB_GROUP_LABEL_CLASS =
  "text-sm font-semibold text-gray-900 dark:text-gray-100";

/**
 * Full, non-truncated label. Same text colours as Skip's child labels; the
 * whitespace-nowrap keeps each short navigation name whole.
 */
const ITEM_LABEL_CLASS =
  "whitespace-nowrap text-base font-medium text-gray-900 dark:text-gray-100";

/**
 * The switch, shared with the other Settings rows. `relative` lets the knob's
 * `after` pseudo-element position against the track itself, since the label
 * wraps more than the switch. `ml-auto` pins every switch to the column's right
 * edge so labels of different lengths cannot stagger the toggles.
 */
const SWITCH_CLASS = `${SWITCH_TRACK_CLASS} relative shrink-0 ml-auto`;

interface WatchBarCellProps {
  testId: string;
  label: string;
  icon: LucideIcon;
  checked: boolean;
  onChange: (next: boolean) => void;
  index: number;
}

function WatchBarCell({
  testId,
  label,
  icon: Icon,
  checked,
  onChange,
  index,
}: WatchBarCellProps) {
  const isLastColumn = index % GRID_COLUMNS === GRID_COLUMNS - 1;
  return (
    <label
      data-testid={testId}
      data-state={checked ? "on" : "off"}
      className={`${CATEGORY_CELL_CLASS} ${
        isLastColumn ? "" : CATEGORY_DIVIDER_CLASS
      } cursor-pointer`}
    >
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => {
          onChange(e.target.checked);
        }}
        className="sr-only peer"
      />
      <span aria-hidden="true" className={TILE_CLASS}>
        <Icon aria-hidden="true" className={ICON_CLASS} />
      </span>
      <span className={ITEM_LABEL_CLASS}>{label}</span>
      <div aria-hidden="true" className={SWITCH_CLASS} />
    </label>
  );
}

/** One media row: the hook owns the value, the setter writes storage. */
function MediaCell(props: (typeof MEDIA_CELLS)[number] & { index: number }) {
  const { t } = useTranslation();
  const visible = useWatchBarMediaVisible(props.media);
  return (
    <WatchBarCell
      testId={props.testId}
      label={t(props.labelKey)}
      icon={props.icon}
      checked={visible}
      index={props.index}
      onChange={(next) => {
        setWatchBarMediaVisible(props.media, next);
      }}
    />
  );
}

/** One location row: same shape, different preference. */
function LocationCell(
  props: (typeof LOCATION_CELLS)[number] & { index: number },
) {
  const { t } = useTranslation();
  const visible = useWatchBarLocationVisible(props.location);
  return (
    <WatchBarCell
      testId={props.testId}
      label={t(props.labelKey)}
      icon={props.icon}
      checked={visible}
      index={props.index}
      onChange={(next) => {
        setWatchBarLocationVisible(props.location, next);
      }}
    />
  );
}

export function WatchBarSection() {
  const { t } = useTranslation();
  /**
   * Local disclosure state, matching SkipSegmentsSection: collapsed on first
   * render, toggled only by the header button, never persisted to storage.
   */
  const [isSectionOpen, setIsSectionOpen] = useState(false);

  return (
    <div data-testid={SECTION_ID} className={SETTINGS_GROUP_CLASS}>
      <div data-testid="watch-bar-header" className={HEADER_ROW_CLASS}>
        <button
          type="button"
          data-testid={SECTION_TOGGLE_TESTID}
          aria-expanded={isSectionOpen}
          aria-controls={SECTION_PANEL_ID}
          onClick={() => {
            setIsSectionOpen((previous) => !previous);
          }}
          className={SECTION_TOGGLE_CLASS}
        >
          <span className="flex items-center gap-4 min-w-0">
            <span data-testid="watch-bar-header-tile" className={TILE_CLASS}>
              <ListMusic aria-hidden="true" className={ICON_CLASS} />
            </span>
            <span className={HEADER_TEXT_CLASS}>
              <h2 className={SETTINGS_GROUP_TITLE_CLASS}>
                {t(SECTION_TITLE_KEY)}
              </h2>
              <p className={SETTINGS_GROUP_DESCRIPTION_CLASS}>
                {t(SECTION_DESCRIPTION_KEY)}
              </p>
            </span>
          </span>
          <ChevronDown
            aria-hidden="true"
            data-testid={SECTION_CHEVRON_TESTID}
            className={`${SECTION_CHEVRON_CLASS} ${
              isSectionOpen ? "rotate-180" : ""
            }`}
          />
        </button>
      </div>

      <div
        id={SECTION_PANEL_ID}
        data-testid={SECTION_PANEL_TESTID}
        className={isSectionOpen ? GUIDE_CLASS : PANEL_CLASS}
      >
        {isSectionOpen ? (
          <div className="flex flex-col gap-2 pt-4">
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
        ) : null}
      </div>
    </div>
  );
}

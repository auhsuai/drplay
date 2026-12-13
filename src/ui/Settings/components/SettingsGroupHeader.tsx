/**
 * The heading block every Settings group shares, plus the four class constants
 * that make the whole page one layout instead of ten near-copies.
 *
 * A group is always the same three things: a short label, ONE line saying what
 * the group is for, and a run of rows. Sizes are therefore literal constants,
 * not per-section choices — a section that decided its own heading size was
 * exactly how the page grew ten visual tiers.
 *
 * The label wears the brand colour, as it did before the restructure: the
 * brand marks what level you are reading, not only what you can click, and a
 * page whose ten group labels lost that colour read as one flat wall of rows.
 * Only the colour came back — the `text-xs uppercase tracking-wider` sizing
 * from 2b stays, because that is what made the ten labels one level.
 */

/** The one group label style: 12px, semibold, uppercase, brand-coloured. */
export const SETTINGS_GROUP_TITLE_CLASS =
  "text-xs font-semibold uppercase tracking-wider text-brand-text";

/** The one group description style: 14px, muted, one line. */
export const SETTINGS_GROUP_DESCRIPTION_CLASS =
  "text-sm text-gray-500 dark:text-gray-400";

/** Rows inside one group: 12px between them, never a per-row vertical margin. */
export const SETTINGS_GROUP_CLASS = "flex flex-col gap-3";

/**
 * The shipped switch track, shared by every toggle row on this page (minimize
 * to tray, metadata fetch, resume playback, and the sync rows).
 *
 * One literal string keeps the switches identical; a per-row copy would drift.
 * Moved here verbatim from `SettingsTab.tsx` when the sync section became the
 * first toggle group outside that file: NOT one character of the class list
 * changed, so every switch still paints exactly as before.
 */
export const SWITCH_TRACK_CLASS =
  "w-11 h-6 bg-gray-200 dark:bg-[#2A2A2A] peer-focus-visible:ring-2 peer-focus-visible:ring-brand-primary/40 rounded-full peer peer-checked:after:translate-x-full rtl:peer-checked:after:-translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:start-[2px] after:bg-white after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-brand-primary";

/**
 * One row: label block on the left, control on the right, one horizontal inset.
 *
 * `px-3` is the page's ONLY horizontal inset for row content, and it exists so
 * the 48px tiles, the text of a card and the borders of the error-log card all
 * start on the same axis. Vertical rhythm is the group's `gap-3` — a row that
 * carried its own `pt-4 pb-6` would fight that gap and make two adjacent rows
 * look like two sections.
 */
export const SETTINGS_ROW_CLASS =
  "flex items-center justify-between gap-4 px-3";

interface SettingsGroupHeaderProps {
  title: string;
  description: string;
}

/**
 * Label + description in one block, so a section cannot drift by wrapping them
 * differently. `gap-1` (4px) is the whole step between them: any more and the
 * description reads as a paragraph about the section instead of its subtitle.
 *
 * The `px-3` here is the same inset the rows use, so the label sits exactly
 * above the row content it names.
 */
export function SettingsGroupHeader({
  title,
  description,
}: SettingsGroupHeaderProps) {
  return (
    <div className="flex flex-col gap-1 px-3">
      <h2 className={SETTINGS_GROUP_TITLE_CLASS}>{title}</h2>
      <p className={SETTINGS_GROUP_DESCRIPTION_CLASS}>{description}</p>
    </div>
  );
}

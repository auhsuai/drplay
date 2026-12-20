export const SECTION_ID = "skip-segments-section";
export const SECTION_PANEL_ID = "skip-segments-section-panel";
export const SECTION_TOGGLE_TESTID = "skip-segments-section-toggle";
export const SECTION_CHEVRON_TESTID = "skip-segments-section-chevron";
export const SECTION_PANEL_TESTID = "skip-segments-section-panel";
export const CATEGORY_GRID_TESTID = "skip-segments-category-grid";
export const CATEGORY_GUIDE_TESTID = "skip-segments-category-guide";

/**
 * The category dot: `SKIP_CATEGORY_STYLE.dot` carries colour only, so size and
 * shape live here (identical string to `SkipSegmentsDialog`'s `DOT_CLASS`).
 */
export const DOT_CLASS = "w-3 h-3 rounded-full shrink-0";

/**
 * 3 rows x 2 columns, indented to the LABEL edge of the child row above it
 * (pl-8 + 48px tile + 16px gap = pl-24), so the category names sit under the
 * "Skip these categories" text rather than under its icon — the same
 * relationship the shortcuts panel has between a group label and its commands.
 *
 * Two columns keep every category name readable instead of truncating in a
 * narrow third column. The dropdowns stay narrower than the shared
 * `OptionDropdown` default (`w-44`) — see `CATEGORY_DROPDOWN_TRIGGER_CLASS` —
 * and the grid's own max width is unchanged, so the panel's right edge does not
 * move.
 *
 * The watched-bar grid in another Settings section (the song card) still wears
 * `CATEGORY_GRID_BASE_CLASS`, which keeps its original 3-column template. Skip's
 * grid is therefore defined separately: only its column count differs, while max
 * width, gap, cell box and divider are shared. The indent stays Skip's own:
 * it is derived from THIS panel's 48px child tile, while a section whose rows
 * start at the page's `px-3` inset needs its own left padding (`pl-3`).
 */
export const CATEGORY_GRID_BASE_CLASS =
  "grid grid-cols-3 gap-x-0 max-w-[620px]";

export const CATEGORY_GRID_CLASS =
  "grid grid-cols-2 gap-x-0 max-w-[620px] pl-24";

/**
 * Vertical rail continuing the panel's tree guide through the category grid.
 * The grid's wrapper starts at the panel content's left edge; the parent child
 * tile above is indented `pl-8` (32px) and is 48px wide, so its centre sits
 * 32 + 24 = 56px in (`left-14`), independent of the panel's own border width.
 * 2px thick with the same hairline tokens as the panel rail.
 */
export const CATEGORY_GUIDE_CLASS =
  "absolute top-0 bottom-0 left-14 border-l-2 border-gray-200 dark:border-[#2f3036]";

/** One cell: dot + name + control, with breathing room before the hairline. */
export const CATEGORY_CELL_CLASS =
  "flex items-center gap-2 min-w-0 py-1.5 pr-[18px]";

/**
 * Column hairline, drawn on the cell and dropped on the LAST column so the grid
 * cannot have a trailing rule. Same `#2f3036` dark token as the shortcut slot
 * divider (`ShortcutsSection.tsx`), which is the only hairline colour this
 * feature may use. The decision is index-based (`index % SKIP_GRID_COLUMNS`)
 * instead of a `:nth-child` variant so every class stays a literal Tailwind can
 * see.
 */
export const CATEGORY_DIVIDER_CLASS =
  "border-r border-gray-200 dark:border-[#2f3036] mr-[18px]";

/** Columns per row in the watched-bar grid; its divider rule keys off this. */
export const GRID_COLUMNS = 3;

/** Columns per row in the Skip category grid; its divider rule keys off this. */
export const SKIP_GRID_COLUMNS = 2;

/** Folder scope rows and their test ids. */
export const SCOPE_ROW_TESTID = "chapter-scope-row";
export const SCOPE_SELECT_TESTID = "chapter-scope-select";
export const SCOPE_SCAN_TESTID = "chapter-scope-scan";
export const SCOPE_CANCEL_TESTID = "chapter-scope-cancel";
export const SCOPE_PROGRESS_TESTID = "chapter-scope-progress";
export const SCOPE_SUMMARY_TESTID = "chapter-scope-summary";

/**
 * The narrow dropdown used inside a child row's control slot.
 *
 * Same geometry reasoning as `CATEGORY_DROPDOWN_TRIGGER_CLASS`: the row already
 * spends 48px on a tile plus the label, so a `w-44` trigger would push the label
 * off. It keeps `OptionDropdown`'s identity (background, radius, hover, focus
 * ring) and changes width/padding only.
 */
export const SCOPE_DROPDOWN_TRIGGER_CLASS =
  "flex items-center gap-2 bg-gray-100 dark:bg-[#1f2024] text-gray-900 dark:text-white text-xs font-medium rounded-lg pl-3 pr-2 py-1.5 hover:bg-gray-200 dark:hover:bg-[#2a2b2f] transition-all duration-200 w-[180px] justify-between focus:outline-none focus:ring-2 focus:ring-brand-primary/40 group";

export const SCOPE_DROPDOWN_MENU_CLASS =
  "absolute right-0 top-full mt-1 w-[220px] bg-white dark:bg-[#2a2b2f] rounded-lg shadow-xl p-1 z-50 flex flex-col transform origin-top-right transition-all animate-in fade-in zoom-in-95 duration-200";

/**
 * The progress bar: a Track-sized rail with a brand fill, drawn with literal
 * Tailwind classes so the width can be a style percentage (a dynamic class would
 * be purged). `role="progressbar"` carries the ARIA value, so a screen reader
 * gets the numbers even though the visual is a bar.
 */
export const PROGRESS_TRACK_CLASS =
  "h-1.5 w-full rounded-full bg-gray-200 dark:bg-[#2a2b2f] overflow-hidden";
export const PROGRESS_FILL_CLASS =
  "h-full bg-brand-primary transition-all duration-200";

/**
 * The shared dropdown, narrowed to fit a 3-column grid cell.
 *
 * `OptionDropdown`'s default trigger is `w-44` (176px) with `px-4 py-2.5`: three
 * of those plus dots and names cannot fit a 620px grid. The replacements keep
 * the component's identity (same background, radius, hover and focus ring) and
 * change geometry only:
 * - `w-full` + a `min-w` floor instead of a fixed width, so the cell decides;
 * - `px-3 py-1.5 text-xs` against the cell's `py-1.5`, so a row's height is
 *   driven by the NAME, exactly as the switch version was;
 * - `gap-1` and a 12px chevron, because at this width the default gap+chevron
 *   would eat a third of the trigger.
 * The menu keeps the default width: it is absolutely positioned and only one is
 * open at a time, so it may be wider than the cell without breaking the grid.
 */
export const CATEGORY_DROPDOWN_TRIGGER_CLASS =
  "flex items-center gap-1 bg-gray-100 dark:bg-[#1f2024] text-gray-900 dark:text-white text-xs font-medium rounded-lg pl-2.5 pr-1.5 py-1.5 hover:bg-gray-200 dark:hover:bg-[#2a2b2f] transition-all duration-200 w-full min-w-[86px] justify-between focus:outline-none focus:ring-2 focus:ring-brand-primary/40 group";

export const CATEGORY_DROPDOWN_MENU_CLASS =
  "absolute right-0 top-full mt-1 w-32 bg-white dark:bg-[#2a2b2f] rounded-lg shadow-xl p-1 z-50 flex flex-col transform origin-top-right transition-all animate-in fade-in zoom-in-95 duration-200";

/**
 * The section row, copied from `ShortcutsSection`'s section toggle. `px-3` is
 * the page's one row inset; the vertical rhythm comes from the group's `gap-3`,
 * so the row carries no `pt`/`pb` of its own.
 */
export const SECTION_ROW_CLASS = "flex items-center gap-4 px-3";
export const SECTION_TILE_CLASS =
  "w-12 h-12 rounded-xl bg-brand-primary/10 flex items-center justify-center shrink-0";
export const SECTION_LABEL_CLASS =
  "text-base font-semibold text-gray-900 dark:text-gray-100 truncate";
/**
 * Same trailing geometry as the shortcuts panel: a 20px glyph in a 24px box
 * (`p-0.5`), so the arrow keeps its size and still shares one optical column
 * with the controls of the rows below it.
 */
export const SECTION_CHEVRON_CLASS =
  "w-5 h-5 shrink-0 p-0.5 text-gray-400 group-hover:text-brand-text transition-transform duration-200";

/**
 * Panel child rows. EXACTLY the shape `ShortcutsSection` gives its group rows:
 * pl-8, a 48px tinted tile, a 24px brand icon, then the label. A child of this
 * panel is the same KIND of row as a group of the shortcuts panel, so it must
 * not differ in indent, tile size or icon size.
 */
export const CHILD_TILE_CLASS =
  "w-12 h-12 rounded-xl bg-brand-primary/10 flex items-center justify-center shrink-0";
export const CHILD_ICON_CLASS = "w-6 h-6 text-brand-text";
export const CHILD_ROW_CLASS = "flex items-center gap-4 pl-8";
export const SECTION_CHILD_LABEL_CLASS =
  "text-base font-medium text-gray-900 dark:text-gray-100 min-w-0 truncate";

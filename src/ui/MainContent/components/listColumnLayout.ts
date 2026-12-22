// Shared column grid for the My Drive list: header (FileListHeader) and rows
// (SongCard) MUST use these identical tokens so labels sit pixel-exactly above
// their values. Changing a track here moves both sides together.
export const LIST_ROW_PADDING = "p-3"; // card padding
export const LIST_HEADER_PADDING = "pl-3 pr-3"; // must equal LIST_ROW_PADDING horizontally
export const LIST_GAP = "gap-4";
export const LIST_ICON_TRACK = "w-12"; // icon tile / header spacer
// Name is always visible and never squeezed below its minimum width; the
// title itself truncates with an ellipsis and carries the full name in title.
export const LIST_NAME_TRACK = "flex-1 min-w-[240px]";
// Approved column widths: date 112-144px, size/number ~96px right aligned,
// short text 140-176px. Narrow windows hide secondary columns first (optional
// columns at xl/lg, Date at sm) and never shrink Name below 240px.
export const LIST_DATE_WIDTH = "w-[128px]";
export const LIST_NUMBER_WIDTH = "w-[96px]";
export const LIST_TEXT_WIDTH = "w-[160px]";
export const LIST_SIZE_WIDTH = "w-[96px]";
export const LIST_DATE_TRACK = `hidden sm:block ${LIST_DATE_WIDTH} shrink-0`;
export const LIST_SIZE_TRACK = `${LIST_SIZE_WIDTH} shrink-0 text-right whitespace-nowrap`;
// Two optional column positions between Name and Date modified.
export const LIST_OPTIONAL_RESPONSIVE = [
  "hidden lg:block",
  "hidden xl:block",
] as const;
export const LIST_ACTIONS_TRACK = "w-9"; // 36px MoreMenu trigger box / header settings button box

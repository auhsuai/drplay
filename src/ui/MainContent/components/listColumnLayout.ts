// Shared column grid for the My Drive list: header (FileListHeader) and rows
// (SongCard) MUST use these identical tokens so labels sit pixel-exactly above
// their values. Changing a track here moves both sides together.
export const LIST_ROW_PADDING = "p-3"; // card padding
export const LIST_HEADER_PADDING = "pl-3 pr-3"; // must equal LIST_ROW_PADDING horizontally
export const LIST_GAP = "gap-4";
export const LIST_ICON_TRACK = "w-12"; // icon tile / header spacer
// Name is always visible and takes the remaining width; the title itself
// truncates with an ellipsis and carries the full name in title. min-w-0 lets
// this flex track shrink below its content when the window narrows.
export const LIST_NAME_TRACK = "flex-1 min-w-0";
// Column widths fitted to real content: date 128px (keeps the Date modified
// label + sort icon), size 88px, numbers 80px right aligned, long text 160px,
// short text 112px. Every visible configured column stays visible at all window
// sizes; hidden columns take no space, so only Name shrinks and the right-side
// Date/Size tracks stay anchored.
export const LIST_DATE_WIDTH_PX = 128;
export const LIST_NUMBER_WIDTH_PX = 80;
export const LIST_TEXT_WIDTH_PX = 160;
export const LIST_SHORT_TEXT_WIDTH_PX = 112;
export const LIST_SIZE_WIDTH_PX = 88;
export const LIST_DATE_WIDTH = "w-[128px]";
export const LIST_NUMBER_WIDTH = "w-[80px]";
export const LIST_TEXT_WIDTH = "w-[160px]";
export const LIST_SHORT_TEXT_WIDTH = "w-[112px]";
export const LIST_SIZE_WIDTH = "w-[88px]";
export const LIST_DATE_TRACK = `${LIST_DATE_WIDTH} shrink-0`;
export const LIST_SIZE_TRACK = `${LIST_SIZE_WIDTH} shrink-0 text-right whitespace-nowrap`;
// Two optional column positions between Name and Date modified. Kept as an
// array so header and rows index slots identically; no responsive hiding.
export const LIST_OPTIONAL_RESPONSIVE = ["", ""] as const;
export const LIST_ACTIONS_TRACK = "w-9"; // 36px MoreMenu trigger box / header settings button box

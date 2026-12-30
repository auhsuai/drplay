import { LIST_NAME_TRACK, LIST_TEXT_WIDTH } from "./listColumnLayout";

// Shared column grid for the sports root list: SportsListHeader and
// SportsMatchCard MUST use these identical tracks so columns stay aligned.
// The sports card/header reserve 20px (pr-5) on the right so the trailing
// Time column never sits flush against the card edge; Drive/Telegram lists
// keep their own LIST_ROW_PADDING / LIST_HEADER_PADDING untouched.
export const SPORTS_CARD_PADDING = "p-3 pr-5";
export const SPORTS_HEADER_PADDING = "pl-3 pr-5";
// Team badges/flags live inline before each team name inside the Name track,
// so the sports list no longer reserves a separate leading icon column.
export const SPORTS_NAME_TRACK = LIST_NAME_TRACK;
export const SPORTS_LEAGUE_TRACK = `hidden md:block ${LIST_TEXT_WIDTH} shrink-0`;
export const SPORTS_TIME_TRACK =
  "w-[176px] shrink-0 text-right whitespace-nowrap";

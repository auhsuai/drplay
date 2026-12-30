import type { SportsFixtureRow } from "../db/types";
import type { DriveItem } from "../types";
import {
  SPORTS_CAPABILITIES,
  SPORTS_ROOT_ID,
  sportsMatchFolderId,
} from "./sportsRoot";

/**
 * Maps one cached sports fixture row to a flat DriveItem row. The row is
 * display-only in B1 (no trackInfo, no folder navigation): SportsMatchCard
 * renders it and the synthetic sports-match: id is never sent to Drive.
 */
export function sportsFixtureToDriveItem(row: SportsFixtureRow): DriveItem {
  return {
    id: sportsMatchFolderId(row.id),
    title: row.title,
    isFolder: false,
    sourceKind: "sports",
    parentId: SPORTS_ROOT_ID,
    capabilities: { ...SPORTS_CAPABILITIES },
    sportsMatch: row,
  };
}

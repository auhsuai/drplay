import type { DriveItem } from "../../types";
import {
  expandSelectionToPlan,
  expandTelegramSelectionToPlan,
  type BulkDownloadPlan,
} from "../../utils/folderDownload";
import { isTelegramDriveItem } from "../../utils/telegram";
import { isHhpandaItem } from "../../utils/hhpandaRoot";

export async function buildSelectionPlan(
  items: DriveItem[],
  token: string,
  signal: AbortSignal,
): Promise<BulkDownloadPlan> {
  const telegramItems = items.filter(isTelegramDriveItem);
  // HHPanda rows are synthetic: never expand them through the Drive API.
  const driveItems = items.filter(
    (item) => !isTelegramDriveItem(item) && !isHhpandaItem(item),
  );
  const telegramPlan = expandTelegramSelectionToPlan(telegramItems);
  if (driveItems.length === 0) return telegramPlan;
  // Expand the selection first: a folder's scan tells the user the
  // job's size before any byte moves, and a scan failure fails the
  // job instead of downloading half a folder.
  const drivePlan = await expandSelectionToPlan(driveItems, token, {
    signal,
  });
  return {
    files: [...telegramPlan.files, ...drivePlan.files],
    skipped: [...telegramPlan.skipped, ...drivePlan.skipped],
    unavailable: [...telegramPlan.unavailable, ...drivePlan.unavailable],
    roots: [...telegramPlan.roots, ...drivePlan.roots],
    truncated: telegramPlan.truncated || drivePlan.truncated,
    totalBytes: telegramPlan.totalBytes + drivePlan.totalBytes,
    totalFiles: telegramPlan.totalFiles + drivePlan.totalFiles,
  };
}

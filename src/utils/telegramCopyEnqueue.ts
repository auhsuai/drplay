import { enqueueTelegramCopies } from "./uploadQueue";
import type { TelegramCopyInput } from "./uploadQueue";

/** UI-facing entry point for enqueueing Telegram -> Google Drive copies. */
export function enqueueTelegramCopyTracks(
  items: TelegramCopyInput[],
  parentId: string,
): string[] {
  return enqueueTelegramCopies(items, parentId);
}

import "fake-indexeddb/auto";
import type { DriveItem } from "../types";

// Contract for the extracted pure sort (useDriveListing.ts). Behavior is
// frozen from the pre-extraction switch: cachedTitle (metadata title) wins
// over the filename-derived title for the name/name desc/default cases, while
// the modifiedTime/size tie-breaks use the RAW title (NOT cachedTitle) — this
// asymmetry is load-bearing and must not be "fixed" silently.
export 
const COLLATOR = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base",
});

export function makeItem(
  id: string,
  title: string,
  opts: { isFolder?: boolean; size?: number; modifiedTime?: string } = {},
): DriveItem {
  return {
    id,
    title,
    isFolder: opts.isFolder ?? false,
    size: opts.size,
    modifiedTime: opts.modifiedTime,
  };
}

export const noCache = (): string | undefined => undefined;

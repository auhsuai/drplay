import type { DriveItem } from "../../../types";
import { TABS, type TabKey } from "../../../utils/driveConstants";

export type MainBodyView =
  | { kind: "settings" }
  | { kind: "list" }
  | {
      kind: "empty";
      reason:
        | "search-loading"
        | "search-empty"
        | "listing-error"
        | "telegram-empty"
        | "telegram-scanning"
        | "no-audio";
    };

export function resolveMainBodyView(input: {
  activeTab: TabKey;
  isSearchLoading: boolean;
  filteredItemCount: number;
  hasSearchQuery: boolean;
  listingError: boolean;
  isTelegramRoot: boolean;
  telegramPeerId: string | null;
  telegramPhase: string | null;
}): MainBodyView {
  if (input.activeTab === TABS.settings) return { kind: "settings" };
  if (input.filteredItemCount > 0) return { kind: "list" };
  if (input.isSearchLoading) {
    return { kind: "empty", reason: "search-loading" };
  }
  if (input.hasSearchQuery) {
    return { kind: "empty", reason: "search-empty" };
  }
  if (input.listingError) {
    return { kind: "empty", reason: "listing-error" };
  }
  if (input.isTelegramRoot) {
    return input.telegramPeerId === null || input.telegramPhase === "done"
      ? { kind: "empty", reason: "telegram-empty" }
      : { kind: "empty", reason: "telegram-scanning" };
  }
  return { kind: "empty", reason: "no-audio" };
}

export function shouldHideListChrome(
  isVirtualRoot: boolean,
  isTelegramForumListing: boolean,
  hasSearchQuery: boolean,
): boolean {
  return isVirtualRoot || (isTelegramForumListing && !hasSearchQuery);
}

export function resetSourceFilter<T>(prev: T[]): T[] {
  return prev.length === 0 ? prev : [];
}

export function buildWatchEntries(
  items: readonly DriveItem[],
): { id: string; name: string }[] {
  return items
    .filter((item) => !item.isFolder)
    .map((item) => ({
      id: item.id,
      name: item.trackInfo?.originalName ?? item.title,
    }));
}

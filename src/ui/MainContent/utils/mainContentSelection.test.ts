import { describe, expect, it } from "vitest";
import type { DriveItem } from "../../../types";
import { TABS } from "../../../utils/driveConstants";
import {
  buildWatchEntries,
  resetSourceFilter,
  resolveMainBodyView,
  shouldHideListChrome,
} from "./mainContentSelection";

const baseBodyInput = {
  activeTab: TABS.myDrive,
  isSearchLoading: false,
  filteredItemCount: 0,
  hasSearchQuery: false,
  listingError: false,
  isTelegramRoot: false,
  telegramPeerId: null,
  telegramPhase: null,
};

describe("resolveMainBodyView", () => {
  it.each([
    [
      "settings tab wins over everything",
      { ...baseBodyInput, activeTab: TABS.settings, filteredItemCount: 3 },
      { kind: "settings" },
    ],
    [
      "non-empty list",
      { ...baseBodyInput, filteredItemCount: 2 },
      { kind: "list" },
    ],
    [
      "search in flight for empty result set",
      { ...baseBodyInput, isSearchLoading: true, hasSearchQuery: true },
      { kind: "empty", reason: "search-loading" },
    ],
    [
      "settled search with no results",
      { ...baseBodyInput, hasSearchQuery: true },
      { kind: "empty", reason: "search-empty" },
    ],
    [
      "listing error with retry",
      { ...baseBodyInput, listingError: true },
      { kind: "empty", reason: "listing-error" },
    ],
    [
      "telegram root with unknown peer",
      { ...baseBodyInput, isTelegramRoot: true, telegramPeerId: null },
      { kind: "empty", reason: "telegram-empty" },
    ],
    [
      "telegram root scan done",
      {
        ...baseBodyInput,
        isTelegramRoot: true,
        telegramPeerId: "peer-1",
        telegramPhase: "done",
      },
      { kind: "empty", reason: "telegram-empty" },
    ],
    [
      "telegram root scan still running",
      {
        ...baseBodyInput,
        isTelegramRoot: true,
        telegramPeerId: "peer-1",
        telegramPhase: "scanning",
      },
      { kind: "empty", reason: "telegram-scanning" },
    ],
    [
      "plain empty folder",
      { ...baseBodyInput },
      { kind: "empty", reason: "no-audio" },
    ],
  ] as const)("%s", (_name, input, expected) => {
    expect(resolveMainBodyView(input)).toEqual(expected);
  });
});

describe("shouldHideListChrome", () => {
  it.each([
    ["virtual root always hides chrome", true, false, false, true],
    ["virtual root with forum and query", true, true, true, true],
    ["telegram forum root hides chrome", false, true, false, true],
    ["telegram forum search results keep chrome", false, true, true, false],
    ["normal folder keeps chrome", false, false, false, false],
    ["normal folder search keeps chrome", false, false, true, false],
  ] as const)(
    "%s",
    (
      _name,
      isVirtualRoot,
      isTelegramForumListing,
      hasSearchQuery,
      expected,
    ) => {
      expect(
        shouldHideListChrome(
          isVirtualRoot,
          isTelegramForumListing,
          hasSearchQuery,
        ),
      ).toBe(expected);
    },
  );
});

describe("resetSourceFilter", () => {
  it("keeps the same reference when already empty", () => {
    const prev: string[] = [];
    expect(resetSourceFilter(prev)).toBe(prev);
  });

  it("clears a non-empty selection", () => {
    expect(resetSourceFilter(["google", "telegram"])).toEqual([]);
  });
});

describe("buildWatchEntries", () => {
  const items: DriveItem[] = [
    { id: "folder-1", title: "Folder", isFolder: true },
    {
      id: "file-1",
      title: "Fallback title",
      isFolder: false,
    },
    {
      id: "file-2",
      title: "Title",
      isFolder: false,
      trackInfo: {
        id: "file-2",
        title: "Title",
        artist: "",
        streamUrl: "",
        size: 1,
        originalName: "original.mp3",
      },
    },
  ];

  it("skips folders and falls back to title when originalName is absent", () => {
    expect(buildWatchEntries(items)).toEqual([
      { id: "file-1", name: "Fallback title" },
      { id: "file-2", name: "original.mp3" },
    ]);
  });
});

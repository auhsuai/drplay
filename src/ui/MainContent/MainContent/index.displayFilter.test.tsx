// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { MainContent } from "./index";
import type { DriveFile } from "../../../db/db";
import { db } from "../../../db/db";
import type { DriveItem } from "../../../types";
import { useDriveStore } from "../../../store/driveStore";
import { resetSearchWorkerState } from "../../../search/search.worker";
import { writeDisplayFilterQuery } from "../../../utils/displayFilter";

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: vi.fn(({ count }: { count: number }) => ({
    getVirtualItems: () =>
      Array.from({ length: count }, (_, i) => ({
        index: i,
        key: i,
        size: 92,
        start: i * 92,
      })),
    getTotalSize: () => count * 92,
    measureElement: vi.fn(),
    scrollToIndex: vi.fn(),
    containerRef: { current: document.createElement("div") },
  })),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock("../../../utils/streamPrefetcher", () => ({
  prefetchVisibleTracks: vi.fn(),
  clearPrefetchedStreams: vi.fn(),
}));

vi.mock("../../../utils/normalizeText", () => ({
  normalizeText: (value: string) => value.toLowerCase(),
}));

vi.mock("../components/SongCard", () => ({
  SongCard: ({ item }: { item: DriveItem }) => (
    <button type="button" data-testid="song-card" data-item-id={item.id}>
      {item.title}
    </button>
  ),
}));

vi.mock("../../FolderSelection/FolderSelectionScreen", () => ({
  FolderSelectionScreen: () => <div data-testid="folder-screen-stub" />,
}));

const ROOT_ID = "root";
const FOLDER_MIME = "application/vnd.google-apps.folder";

function makeRow(
  id: string,
  name: string,
  opts: { parentId?: string; isFolder?: boolean } = {},
): DriveFile {
  const isFolder = opts.isFolder ?? false;
  return {
    id,
    name,
    mimeType: isFolder
      ? FOLDER_MIME
      : name.endsWith(".flac")
        ? "audio/flac"
        : "audio/mpeg",
    parentId: opts.parentId ?? ROOT_ID,
    trashed: false,
    isFolder,
    modifiedTime: "2025-01-01T00:00:00.000Z",
    size: 100,
    userEmail: "default",
  };
}

function renderMain() {
  return render(
    <MainContent
      activeTab="My Drive"
      onPlay={vi.fn()}
      isLoading={false}
      onOpenFolder={vi.fn()}
      onBack={vi.fn()}
      hasHistory={false}
      folderHistory={[]}
      currentFolderName="My Drive"
      onBreadcrumbClick={vi.fn()}
      token={null}
      currentFolderId={ROOT_ID}
      onRefresh={vi.fn()}
      currentTrack={null}
    />,
  );
}

function cardIds(): string[] {
  return screen
    .queryAllByTestId("song-card")
    .map((el) => el.getAttribute("data-item-id") ?? "");
}

beforeEach(async () => {
  localStorage.clear();
  await db.files.clear();
  await db.metadataCache.clear();
  await db.playCounts.clear();
  await db.recentTracks.clear();
  await db.telegramTracks.clear();
  resetSearchWorkerState();
  useDriveStore.setState({
    rootFolders: [{ id: ROOT_ID, name: "My Drive" }],
    myDriveScroll: null,
  });
});

afterEach(async () => {
  cleanup();
  localStorage.clear();
  await db.files.clear();
  await db.metadataCache.clear();
  await db.playCounts.clear();
  await db.recentTracks.clear();
  await db.telegramTracks.clear();
  resetSearchWorkerState();
  useDriveStore.setState({ rootFolders: [], myDriveScroll: null });
});

describe("MainContent display filter DOM", () => {
  it("hides non-matching rows live without any hidden count/badge/marker", async () => {
    await db.files.bulkPut([
      makeRow("song.flac", "song.flac"),
      makeRow("song.mp3", "song.mp3"),
      makeRow("albumA", "albumA", { isFolder: true }),
      makeRow("albumB", "albumB", { parentId: "albumA", isFolder: true }),
      makeRow("deep.flac", "deep.flac", { parentId: "albumB" }),
      makeRow("noMatch", "noMatch", { isFolder: true }),
      makeRow("onlyMp3.mp3", "onlyMp3.mp3", { parentId: "noMatch" }),
    ]);
    renderMain();

    await waitFor(() => {
      expect(cardIds()).toContain("song.flac");
      expect(cardIds()).toContain("song.mp3");
    });

    act(() => {
      writeDisplayFilterQuery("type:flac");
    });

    await waitFor(() => {
      const ids = cardIds();
      expect(ids).toContain("song.flac");
      expect(ids).not.toContain("song.mp3");
      expect(ids).toContain("albumA");
      expect(ids).not.toContain("noMatch");
    });

    const bodyText = document.body.textContent ?? "";
    expect(bodyText).not.toContain("song.mp3");
    expect(bodyText).not.toContain("onlyMp3.mp3");
    expect(bodyText).not.toMatch(/\bhidden\b/i);
    expect(document.querySelector('[data-testid*="hidden"]')).toBeNull();
    expect(document.querySelector('[data-testid*="filter-count"]')).toBeNull();
  });

  it("keeps showing all rows when the filter is inactive or cleared", async () => {
    await db.files.bulkPut([
      makeRow("one.flac", "one.flac"),
      makeRow("two.mp3", "two.mp3"),
    ]);
    renderMain();
    await waitFor(() => {
      expect(cardIds()).toContain("one.flac");
      expect(cardIds()).toContain("two.mp3");
    });

    act(() => {
      writeDisplayFilterQuery("type:flac");
    });
    await waitFor(() => {
      expect(cardIds()).toEqual(["one.flac"]);
    });

    act(() => {
      writeDisplayFilterQuery("");
    });
    await waitFor(() => {
      expect(cardIds()).toContain("one.flac");
      expect(cardIds()).toContain("two.mp3");
    });
  });
});

// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, act } from "@testing-library/react";
import { SongCard } from "./index";
import { getTrackMetadata } from "../../../../utils/metadata";
import type { DriveItem } from "../../../../types";

vi.mock("../../../../utils/metadata", () => ({
  getTrackMetadata: vi.fn(),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown> | string) =>
      typeof options === "string" ? options : key,
  }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

const mockedFetch = vi.mocked(getTrackMetadata);

function makeFileItem(over: Partial<DriveItem> = {}): DriveItem {
  return {
    id: "track-1",
    title: "My Song",
    isFolder: false,
    trackInfo: {
      id: "track-1",
      title: "My Song",
      artist: "",
      streamUrl: "",
      size: 1000,
      originalName: "my song.mp3",
    },
    ...over,
  };
}

const baseProps = {
  onPlay: () => {},
  onOpenFolder: () => {},
  token: "tok",
  currentFolderId: "root",
  currentFolderName: "Root",
  folderHistory: [],
  onRefresh: () => {},
};

const FULL_PATH =
  "Root Folders / Movie / 难忘的Teresa Teng / Very Long Folder Name";

describe("SongCard file path on the metadata line", () => {
  beforeEach(() => {
    mockedFetch.mockReset();
    mockedFetch.mockResolvedValue({
      title: "Fetched Title",
      artist: "Artist A",
      duration: 125,
      durationEstimated: false,
      size: 1000,
      pictureData: null,
      pictureFormat: undefined,
    } as never);
  });

  afterEach(() => {
    cleanup();
  });

  it("renders metadata then path on the same line, full path in title, truncated with ellipsis classes", async () => {
    render(
      <SongCard {...baseProps} item={makeFileItem()} filePath={FULL_PATH} />,
    );

    const subtitle = await screen.findByTestId("song-card-subtitle");
    const metadata = await screen.findByTestId("song-card-metadata");
    const path = screen.getByTestId("song-card-file-path");

    expect(metadata.textContent).toBe("Artist A • 2:05");
    expect(path.textContent).toBe(FULL_PATH);
    expect(path.getAttribute("title")).toBe(FULL_PATH);
    expect(path.className).toContain("truncate");
    expect(path.className).toContain("min-w-0");
    expect(path.className).toContain("text-[11px]");
    expect(metadata.className).toContain("truncate");
    expect(metadata.className).toContain("min-w-0");
    expect(metadata.className).not.toContain("shrink-0");
    expect(metadata.parentElement).toBe(subtitle);
    expect(path.parentElement).toBe(subtitle);
    expect(subtitle.children[0]).toBe(metadata);
    expect(subtitle.children[1]).toBe(path);
    expect(subtitle.textContent?.indexOf("Artist A • 2:05")).toBe(0);
    expect(subtitle.textContent?.indexOf(FULL_PATH)).toBeGreaterThan(0);
  });

  it("still renders the path line when artist and duration are both unknown", async () => {
    mockedFetch.mockResolvedValue({
      title: "Fetched Title",
      artist: null,
      duration: 0,
      durationEstimated: false,
      size: 0,
      pictureData: null,
      pictureFormat: undefined,
    } as never);
    render(
      <SongCard
        {...baseProps}
        item={makeFileItem()}
        filePath="My Drive / Inbox"
      />,
    );
    await waitFor(() => {
      expect(mockedFetch).toHaveBeenCalledTimes(1);
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.getByTestId("song-card-subtitle")).not.toBeNull();
    expect(screen.queryByTestId("song-card-metadata")).toBeNull();
    const path = screen.getByTestId("song-card-file-path");
    expect(path.textContent).toBe("My Drive / Inbox");
    expect(path.getAttribute("title")).toBe("My Drive / Inbox");
  });

  it("folder rows never render a file path", () => {
    render(
      <SongCard
        {...baseProps}
        item={makeFileItem({ isFolder: true, trackInfo: undefined })}
        filePath="My Drive / Music"
      />,
    );
    expect(screen.getByText("drive.folders")).not.toBeNull();
    expect(screen.queryByTestId("song-card-file-path")).toBeNull();
  });

  it("re-renders when only filePath changes (memo comparator includes filePath)", async () => {
    const item = makeFileItem();
    const { rerender } = render(
      <SongCard {...baseProps} item={item} filePath="My Drive / First" />,
    );
    expect((await screen.findByTestId("song-card-file-path")).textContent).toBe(
      "My Drive / First",
    );

    rerender(
      <SongCard {...baseProps} item={item} filePath="My Drive / Second" />,
    );
    expect(screen.getByTestId("song-card-file-path").textContent).toBe(
      "My Drive / Second",
    );
    expect(screen.queryByText("My Drive / First")).toBeNull();
  });
});

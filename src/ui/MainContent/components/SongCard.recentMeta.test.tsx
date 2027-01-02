// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import en from "../../../locales/en/translation.json";
import { SongCard } from "./SongCard";
import type { DriveItem, Track } from "../../../types";

const mocks = vi.hoisted(() => ({
  getTrackMetadata: vi.fn(),
}));

vi.mock("../../../utils/metadata", () => ({
  getTrackMetadata: mocks.getTrackMetadata,
}));

vi.mock("react-i18next", () => {
  const resolveKey = (key: string): string | undefined => {
    let acc: unknown = en;
    for (const part of key.split(".")) {
      if (typeof acc === "object" && acc !== null) {
        acc = (acc as Record<string, unknown>)[part];
      } else {
        return undefined;
      }
    }
    return typeof acc === "string" ? acc : undefined;
  };
  return {
    useTranslation: () => ({
      t: (key: string) => resolveKey(key) ?? key,
    }),
    initReactI18next: { type: "3rdParty", init: () => {} },
  };
});

const baseProps = {
  onPlay: () => {},
  onOpenFolder: () => {},
  token: "tok",
  currentFolderId: "recent",
  currentFolderName: "Recent",
  folderHistory: [],
  onRefresh: () => {},
};

function makeTrack(over: Partial<Track> = {}): Track {
  return {
    id: "track-1",
    title: "Tập 1",
    artist: "",
    streamUrl: "",
    originalName: "Tập 1.mp4",
    ...over,
  };
}

function makeItem(trackInfo: Track, over: Partial<DriveItem> = {}): DriveItem {
  return {
    id: trackInfo.id,
    title: trackInfo.title,
    isFolder: false,
    trackInfo,
    ...over,
  };
}

describe("SongCard history metadata for Recent Files", () => {
  beforeEach(() => {
    mocks.getTrackMetadata.mockReset();
    mocks.getTrackMetadata.mockResolvedValue({
      title: "Fetched Title",
      artist: "Server Artist",
      duration: 125,
      durationEstimated: false,
      size: 1000,
      pictureData: null,
      pictureFormat: undefined,
    });
  });

  afterEach(() => {
    cleanup();
  });

  it("shows show title · web source for HHPanda without depending on meta.loaded", () => {
    const item = makeItem(
      makeTrack({
        id: "hhpanda:show:1",
        source: "hhpanda",
        parentName: "Tên phim",
        artist: "Vietsub • Thuyết Minh",
      }),
      { sourceKind: "hhpanda" },
    );
    render(<SongCard {...baseProps} item={item} historyMetadata />);
    expect(screen.getByTestId("song-card-metadata").textContent).toBe(
      "Tên phim · HHPanda",
    );
    expect(screen.queryByText(/Server Artist/)).toBeNull();
  });

  it("shows show title · SieuTamPhim for STP episodes", () => {
    const item = makeItem(
      makeTrack({
        id: "stp:show:1",
        source: "sieutamphim",
        parentName: "Phim STP",
      }),
      { sourceKind: "sieutamphim" },
    );
    render(<SongCard {...baseProps} item={item} historyMetadata />);
    expect(screen.getByTestId("song-card-metadata").textContent).toBe(
      "Phim STP · SieuTamPhim",
    );
  });

  it("shows the Rophim show title and ignores the server folder name", () => {
    const item = makeItem(
      makeTrack({
        id: "source3:show:ep",
        source: "source3",
        parentName: "KK - Vietsub",
        showTitle: "Dragon Ball",
        originalName: "Tập 1.mp4",
      }),
      { sourceKind: "source3" },
    );
    render(<SongCard {...baseProps} item={item} historyMetadata />);
    expect(screen.getByTestId("song-card-metadata").textContent).toBe(
      "Dragon Ball · Rophim",
    );
  });

  it("shows only the source label for an unresolved Rophim row", () => {
    const item = makeItem(
      makeTrack({
        id: "source3:show:ep",
        source: "source3",
        parentName: "KK - Vietsub",
      }),
      { sourceKind: "source3" },
    );
    render(<SongCard {...baseProps} item={item} historyMetadata />);
    expect(screen.getByTestId("song-card-metadata").textContent).toBe("Rophim");
    expect(screen.queryByTestId("song-card-history-title")).toBeNull();
  });

  it("shows folder · Google Drive for Drive history rows", () => {
    const item = makeItem(makeTrack({ parentName: "Folder A" }));
    render(<SongCard {...baseProps} item={item} historyMetadata />);
    expect(screen.getByTestId("song-card-metadata").textContent).toBe(
      "Folder A · Google Drive",
    );
  });

  it("shows only Google Drive when the Drive folder name is absent", () => {
    const item = makeItem(makeTrack());
    render(<SongCard {...baseProps} item={item} historyMetadata />);
    expect(screen.getByTestId("song-card-metadata").textContent).toBe(
      "Google Drive",
    );
  });

  it("shows folder · Shared for Shared history rows", () => {
    const item = makeItem(
      makeTrack({ source: "shared", parentName: "Shared Folder" }),
      { sourceKind: "shared" },
    );
    render(<SongCard {...baseProps} item={item} historyMetadata />);
    expect(screen.getByTestId("song-card-metadata").textContent).toBe(
      "Shared Folder · Shared",
    );
  });

  it("shows channel/topic · Telegram for Telegram history rows", () => {
    const item = makeItem(
      makeTrack({ source: "telegram", parentName: "Channel Topic" }),
      { sourceKind: "telegram" },
    );
    render(<SongCard {...baseProps} item={item} historyMetadata />);
    expect(screen.getByTestId("song-card-metadata").textContent).toBe(
      "Channel Topic · Telegram",
    );
  });

  it("truncates only the show title and keeps the source plus 24px clearance on one line", () => {
    const longTitle =
      "Một bộ phim có tên rất rất dài để kiểm tra cắt dòng và giữ tên nguồn";
    const item = makeItem(
      makeTrack({
        id: "hhpanda:show:long",
        source: "hhpanda",
        parentName: longTitle,
      }),
      { sourceKind: "hhpanda" },
    );
    const { container } = render(
      <SongCard {...baseProps} item={item} historyMetadata />,
    );
    const line = screen.getByTestId("song-card-metadata");
    const title = screen.getByTestId("song-card-history-title");
    const source = screen.getByTestId("song-card-history-source");
    expect(line.textContent).toBe(`${longTitle} · HHPanda`);
    expect(line.className).toContain("flex");
    expect(line.className).toContain("min-w-0");
    expect(line.className).toContain("pr-2");
    expect(title.textContent).toBe(longTitle);
    expect(title.getAttribute("title")).toBe(longTitle);
    expect(title.className).toContain("truncate");
    expect(title.className).toContain("min-w-0");
    expect(source.textContent).toBe("HHPanda");
    expect(source.className).toContain("shrink-0");
    expect(source.className).not.toContain("truncate");
    const row = container.querySelector(".p-3");
    expect(row?.className).toContain("gap-4");
  });

  it("shows compact folder path · Google Drive with full tooltip for Drive history rows", () => {
    const fullPath =
      "My Drive / Nhạc / FLAC / Artist / Album / Cigarettes After Sex";
    const item = makeItem(makeTrack({ parentId: "folder-leaf" }));
    render(
      <SongCard
        {...baseProps}
        item={item}
        historyMetadata
        resolvedFolderPath={fullPath}
      />,
    );
    const line = screen.getByTestId("song-card-metadata");
    expect(line.textContent).toBe(
      "…/FLAC/Artist/Album/Cigarettes After Sex · Google Drive",
    );
    const path = screen.getByTestId("song-card-history-path");
    expect(path.getAttribute("title")).toBe(fullPath);
    expect(path.getAttribute("dir")).toBe("rtl");
    expect(path.className).toContain("truncate");
    expect(path.className).toContain("min-w-0");
    const source = screen.getByTestId("song-card-history-source");
    expect(source.textContent).toBe("Google Drive");
    expect(source.className).toContain("shrink-0");
  });

  it("shows short paths without an ellipsis for history rows", () => {
    const item = makeItem(makeTrack({ parentId: "folder-leaf" }));
    render(
      <SongCard
        {...baseProps}
        item={item}
        historyMetadata
        resolvedFolderPath="My Drive / Nhạc / FLAC"
      />,
    );
    expect(screen.getByTestId("song-card-metadata").textContent).toBe(
      "My Drive/Nhạc/FLAC · Google Drive",
    );
    expect(
      screen.getByTestId("song-card-history-path").getAttribute("title"),
    ).toBe("My Drive / Nhạc / FLAC");
  });

  it("shows path · Shared for Shared history rows", () => {
    const fullPath =
      "Root Folders / Shared With Me / Music / Bolero / 90s / Mix";
    const item = makeItem(
      makeTrack({ source: "shared", parentId: "shared-leaf" }),
      { sourceKind: "shared" },
    );
    render(
      <SongCard
        {...baseProps}
        item={item}
        historyMetadata
        resolvedFolderPath={fullPath}
      />,
    );
    expect(screen.getByTestId("song-card-metadata").textContent).toBe(
      "…/Music/Bolero/90s/Mix · Shared",
    );
    expect(
      screen.getByTestId("song-card-history-path").getAttribute("title"),
    ).toBe(fullPath);
  });

  it("shows channel/topic · Telegram for Telegram topic history rows", () => {
    const item = makeItem(
      makeTrack({
        source: "telegram",
        parentId: "telegram-topic:-1001:7",
        parentName: "NHAC TET",
      }),
      { sourceKind: "telegram" },
    );
    render(
      <SongCard
        {...baseProps}
        item={item}
        historyMetadata
        resolvedFolderPath="My Channel"
      />,
    );
    expect(screen.getByTestId("song-card-metadata").textContent).toBe(
      "My Channel/NHAC TET · Telegram",
    );
    expect(
      screen.getByTestId("song-card-history-path").getAttribute("title"),
    ).toBe("My Channel / NHAC TET");
  });

  it("does not duplicate the channel name for Telegram non-topic history rows", () => {
    const item = makeItem(
      makeTrack({
        source: "telegram",
        parentId: "telegram--1001",
        parentName: "My Channel",
      }),
      { sourceKind: "telegram" },
    );
    render(
      <SongCard
        {...baseProps}
        item={item}
        historyMetadata
        resolvedFolderPath="My Channel"
      />,
    );
    expect(screen.getByTestId("song-card-metadata").textContent).toBe(
      "My Channel · Telegram",
    );
  });

  it("keeps show title · web source unchanged even when a path is present", () => {
    const item = makeItem(
      makeTrack({
        id: "hhpanda:show:path",
        source: "hhpanda",
        parentName: "Tên phim",
      }),
      { sourceKind: "hhpanda" },
    );
    render(
      <SongCard
        {...baseProps}
        item={item}
        historyMetadata
        resolvedFolderPath="My Drive / Should Not Show"
      />,
    );
    expect(screen.getByTestId("song-card-metadata").textContent).toBe(
      "Tên phim · HHPanda",
    );
    expect(screen.queryByTestId("song-card-history-path")).toBeNull();
    const title = screen.getByTestId("song-card-history-title");
    expect(title.textContent).toBe("Tên phim");
    expect(title.getAttribute("title")).toBe("Tên phim");
  });

  it("shows compact folder path metadata with full tooltip for Recently Added rows", () => {
    const fullPath =
      "My Drive / Nhạc / FLAC / Artist / Album / Cigarettes After Sex";
    const item = makeItem(makeTrack({ parentId: "folder-leaf" }));
    render(
      <SongCard {...baseProps} item={item} resolvedFolderPath={fullPath} />,
    );
    const path = screen.getByTestId("song-card-folder-path");
    expect(path.textContent).toBe("…/FLAC/Artist/Album/Cigarettes After Sex");
    expect(path.getAttribute("title")).toBe(fullPath);
    expect(path.className).toContain("flex");
    expect(path.className).toContain("min-w-0");
    expect(path.className).toContain("pr-2");
    expect(path.className).toContain("text-[11px]");
    expect(screen.queryByText(/Server Artist/)).toBeNull();
  });

  it("never renders a path for folder rows", () => {
    const item = makeItem(makeTrack(), { isFolder: true });
    render(
      <SongCard
        {...baseProps}
        item={item}
        resolvedFolderPath="My Drive / Nhạc / FLAC"
      />,
    );
    expect(screen.queryByTestId("song-card-folder-path")).toBeNull();
    expect(screen.queryByTestId("song-card-history-path")).toBeNull();
    expect(screen.queryByTestId("song-card-file-path")).toBeNull();
  });

  it("keeps the artist • duration subtitle for normal library rows", async () => {
    const item = makeItem(makeTrack());
    render(<SongCard {...baseProps} item={item} />);
    await waitFor(() => {
      expect(screen.getByTestId("song-card-metadata").textContent).toBe(
        "Server Artist • 2:05",
      );
    });
  });
});

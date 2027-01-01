// @vitest-environment jsdom
import { mockedFetch, makeItem, baseProps } from "./songCardTestUtils";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { SongCard } from "./SongCard";
import { FileListHeader } from "./FileListHeader";
import { LIST_NAME_TRACK } from "./listColumnLayout";
import type { DriveItem } from "../../../types";
import {
  DEFAULT_LIST_COLUMNS_CONFIG,
  assignOptionalColumn,
  setMetadataField,
  toggleFixedColumn,
} from "../../../utils/listColumnsConfig";

function metadata(over: Record<string, unknown>): never {
  return {
    title: "Fetched Title",
    artist: null,
    duration: 0,
    durationEstimated: false,
    size: 0,
    pictureData: null,
    pictureFormat: undefined,
    ...over,
  } as never;
}

function configWithMetadata(fields: Parameters<typeof setMetadataField>[1][]) {
  return fields.reduce(
    (config, field) => setMetadataField(config, field, true),
    DEFAULT_LIST_COLUMNS_CONFIG,
  );
}

describe("SongCard list columns", () => {
  beforeEach(() => {
    mockedFetch.mockReset();
    mockedFetch.mockResolvedValue(
      metadata({ artist: "Artist A", duration: 125 }),
    );
  });

  afterEach(() => {
    cleanup();
  });

  it("default keeps Name (flexible min-w-0, ellipsis + full-name tooltip), Date and Size columns and existing subtitle", async () => {
    const { container } = render(
      <SongCard
        {...baseProps}
        item={makeItem({
          modifiedTime: "2026-03-01T12:00:00.000Z",
          size: 5 * 1024 * 1024,
        })}
      />,
    );
    const title = container.querySelector("h3") as HTMLElement;
    expect(title.className).toContain("truncate");
    expect(title.getAttribute("title")).toBe("my song.mp3");
    const nameTrack = title.parentElement as HTMLElement;
    expect(nameTrack.className).toContain("flex-1");
    expect(nameTrack.className).toContain("min-w-0");
    expect(nameTrack.className).not.toContain("min-w-[240px]");
    expect(nameTrack.className.split(" ")).not.toContain("hidden");
    expect(container.querySelector('[data-column="modified"]')).not.toBeNull();
    const sizeCell = container.querySelector(
      '[data-column="size"]',
    ) as HTMLElement;
    expect(sizeCell.className).toContain("w-[96px]");
    expect(sizeCell.className).toContain("text-right");
    expect(container.querySelector("[data-column-placeholder]")).toBeNull();
    expect(screen.queryByTestId("song-card-metadata-line")).toBeNull();
    const subtitle = await screen.findByTestId("song-card-metadata");
    expect(subtitle.textContent).toBe("Artist A • 2:05");
    expect(subtitle.className).toContain("truncate");
    expect(subtitle.className).toContain("min-w-0");
    expect(subtitle.className).not.toContain("shrink-0");
  });

  it("renders configured columns with values, right alignment and unknown dim dashes", async () => {
    mockedFetch.mockResolvedValue(
      metadata({
        artist: "Artist A",
        album: "Album A",
        bitrate: 3_200_000,
        duration: 125,
      }),
    );
    const twoCols = assignOptionalColumn(
      assignOptionalColumn(DEFAULT_LIST_COLUMNS_CONFIG, 0, "album"),
      1,
      "bitrate",
    );
    const { container } = render(
      <SongCard {...baseProps} item={makeItem()} columnsConfig={twoCols} />,
    );
    const albumCell = container.querySelector(
      '[data-column="album"]',
    ) as HTMLElement;
    const bitrateCell = container.querySelector(
      '[data-column="bitrate"]',
    ) as HTMLElement;
    await waitFor(() => {
      expect(albumCell.textContent).toBe("Album A");
      expect(bitrateCell.textContent).toBe("3.2 Mbps");
    });
    expect(bitrateCell.className).toContain("w-[96px]");
    expect(bitrateCell.className).toContain("text-right");
    cleanup();

    const yearConfig = setMetadataField(
      toggleFixedColumn(DEFAULT_LIST_COLUMNS_CONFIG, "size", false),
      "size",
      true,
    );
    const { container: c2 } = render(
      <SongCard
        {...baseProps}
        item={makeItem()}
        columnsConfig={assignOptionalColumn(yearConfig, 0, "year")}
      />,
    );
    const yearCell = c2.querySelector('[data-column="year"]') as HTMLElement;
    expect(yearCell.textContent).toBe("—");
    expect(yearCell.getAttribute("data-unknown")).toBe("true");
    expect(yearCell.className).toContain("text-gray-400");
    // Size moved to metadata: column shows a width-preserving placeholder.
    const sizePlaceholder = c2.querySelector(
      '[data-column-placeholder="size"]',
    ) as HTMLElement;
    expect(sizePlaceholder.className).toContain("w-[96px]");
  });

  it("hidden columns keep exact-width placeholders without shifting Name/Date", () => {
    let config = toggleFixedColumn(
      DEFAULT_LIST_COLUMNS_CONFIG,
      "modified",
      false,
    );
    config = toggleFixedColumn(config, "size", false);
    config = assignOptionalColumn(
      assignOptionalColumn(config, 0, "artist"),
      0,
      null,
    );
    const { container } = render(
      <SongCard {...baseProps} item={makeItem()} columnsConfig={config} />,
    );
    const artist = container.querySelector(
      '[data-column-placeholder="artist"]',
    ) as HTMLElement;
    const modified = container.querySelector(
      '[data-column-placeholder="modified"]',
    ) as HTMLElement;
    const size = container.querySelector(
      '[data-column-placeholder="size"]',
    ) as HTMLElement;
    expect(artist.className).toContain("w-[160px]");
    expect(artist.className).toContain("shrink-0");
    expect(artist.className).not.toContain("hidden");
    expect(modified.className).toContain("w-[128px]");
    expect(modified.className).toContain("shrink-0");
    expect(modified.className).not.toContain("hidden");
    expect(size.className).toContain("w-[96px]");
    expect(size.className).toContain("shrink-0");
    expect(container.querySelector('[data-column="artist"]')).toBeNull();
    const nameTrack = container.querySelector("h3")?.parentElement;
    expect(nameTrack?.className).toContain("flex-1");
    expect(nameTrack?.className).toContain("min-w-0");
    expect(nameTrack?.className).not.toContain("min-w-[240px]");
  });

  it("keeps every configured column and the trailing actions track with no responsive hiding", () => {
    let config = assignOptionalColumn(DEFAULT_LIST_COLUMNS_CONFIG, 0, "artist");
    config = assignOptionalColumn(config, 1, "album");
    const { container } = render(
      <SongCard {...baseProps} item={makeItem()} columnsConfig={config} />,
    );
    const nameTrack = container.querySelector("h3")
      ?.parentElement as HTMLElement;
    expect(nameTrack.className).toContain("flex-1");
    expect(nameTrack.className).toContain("min-w-0");
    for (const column of ["artist", "album", "modified", "size"]) {
      const cell = container.querySelector(
        `[data-column="${column}"]`,
      ) as HTMLElement;
      expect(cell).not.toBeNull();
      expect(cell.className).toContain("shrink-0");
      expect(cell.className).not.toContain("hidden");
    }
    const actions = container.querySelector(".w-9") as HTMLElement | null;
    expect(actions).not.toBeNull();
    expect(actions?.className).toContain("shrink-0");
    expect(actions?.className).toContain("justify-end");
  });

  it("header and row share the same Name/Date/Size/actions tracks so columns stay aligned", () => {
    localStorage.clear();
    const { container } = render(
      <>
        <FileListHeader sortOption="name" onSortChange={() => {}} />
        <SongCard {...baseProps} item={makeItem()} />
      </>,
    );
    const headers = screen.getAllByRole("columnheader");
    const nameHeader = headers.find(
      (el) => el.textContent === "drive.col_name",
    );
    const dateHeader = headers.find(
      (el) => el.textContent === "drive.col_date_modified",
    );
    const sizeHeader = headers.find(
      (el) => el.textContent === "drive.col_size",
    );
    expect(nameHeader?.className).toContain(LIST_NAME_TRACK);
    const nameTrack = container.querySelector("h3")?.parentElement;
    expect(nameTrack?.className).toContain(LIST_NAME_TRACK);
    const dateCell = container.querySelector(
      '[data-column="modified"]',
    ) as HTMLElement;
    const sizeCell = container.querySelector(
      '[data-column="size"]',
    ) as HTMLElement;
    expect(dateHeader?.className).toBeTruthy();
    expect(dateCell.className).toContain(dateHeader?.className ?? "");
    expect(sizeHeader?.className).toBeTruthy();
    expect(sizeCell.className).toContain(sizeHeader?.className ?? "");
    const headerActions = screen.getByRole("button", {
      name: "drive.columns_settings",
    }).parentElement;
    const rowActions = container.querySelector(".w-9");
    expect(headerActions?.className).toContain("w-9");
    expect(rowActions?.className).toContain("w-9");
    expect(rowActions?.className).toContain("shrink-0");
  });

  it("folder subtitle truncates inside the shrinking Name track", () => {
    render(
      <SongCard
        {...baseProps}
        item={makeItem({
          isFolder: true,
          trackInfo: undefined,
          title: "A very long folder name that should truncate",
        })}
      />,
    );
    const folderLabel = screen.getByText("drive.folders");
    expect(folderLabel.className).toContain("truncate");
    expect(folderLabel.className).toContain("min-w-0");
  });

  it("configured metadata line joins fields with · and renders unknown values as dim dashes", async () => {
    mockedFetch.mockResolvedValue(
      metadata({
        artist: "Artist A",
        duration: 125,
        bitrate: 3_200_000,
        genre: null,
      }),
    );
    const config = configWithMetadata(["artist", "quality", "bitrate"]);
    render(
      <SongCard
        {...baseProps}
        item={makeItem({
          title: "Song",
          trackInfo: {
            ...(makeItem().trackInfo as NonNullable<DriveItem["trackInfo"]>),
            originalName: "song.flac",
          },
        })}
        columnsConfig={config}
      />,
    );
    const line = await screen.findByTestId("song-card-metadata-line");
    await waitFor(() => {
      expect(line.textContent).toBe("Artist A · FLAC · 3.2 Mbps");
    });
    expect(screen.queryByTestId("song-card-metadata")).toBeNull();

    cleanup();
    mockedFetch.mockReset();
    mockedFetch.mockResolvedValue(
      metadata({ artist: "Artist A", duration: 125 }),
    );
    render(
      <SongCard
        {...baseProps}
        item={makeItem()}
        columnsConfig={configWithMetadata(["artist", "album"])}
      />,
    );
    const unknownLine = await screen.findByTestId("song-card-metadata-line");
    await waitFor(() => {
      expect(unknownLine.textContent).toBe("Artist A · —");
    });
    const unknownDash = unknownLine.querySelector('[data-unknown="true"]');
    expect(unknownDash?.textContent).toBe("—");
    expect(unknownDash?.className).toContain("text-gray-400");
  });

  it("renders enriched codec/resolution/subtitle columns and metadata line fields", async () => {
    mockedFetch.mockResolvedValue(
      metadata({
        artist: "Artist A",
        codec: "hevc",
        videoWidth: 1920,
        videoHeight: 1080,
        hasSubtitle: true,
        duration: 125,
      }),
    );
    const config = assignOptionalColumn(
      configWithMetadata(["codec", "resolution", "subtitle"]),
      0,
      "codec",
    );
    const { container } = render(
      <SongCard {...baseProps} item={makeItem()} columnsConfig={config} />,
    );
    const codecCell = container.querySelector(
      '[data-column="codec"]',
    ) as HTMLElement;
    await waitFor(() => {
      expect(codecCell.textContent).toBe("hevc");
    });
    const line = await screen.findByTestId("song-card-metadata-line");
    expect(line.textContent).toBe("1920×1080 · drive.meta_yes");
  });

  it("keeps search file path after the configured metadata line and folder subtitle on folders", async () => {
    const { rerender } = render(
      <SongCard
        {...baseProps}
        item={makeItem()}
        filePath="My Drive / Music"
        columnsConfig={configWithMetadata(["artist"])}
      />,
    );
    const line = await screen.findByTestId("song-card-metadata-line");
    await waitFor(() => {
      expect(line.textContent).toBe("Artist A");
    });
    expect(screen.getByTestId("song-card-file-path").textContent).toBe(
      "My Drive / Music",
    );

    rerender(
      <SongCard
        {...baseProps}
        item={makeItem({
          isFolder: true,
          trackInfo: undefined,
          title: "Folder",
        })}
        columnsConfig={configWithMetadata(["artist"])}
      />,
    );
    expect(screen.getByText("drive.folders")).toBeTruthy();
    expect(screen.queryByTestId("song-card-metadata-line")).toBeNull();
  });

  it("Telegram track rows show trackInfo artist/duration in the metadata line and columns", async () => {
    const telegramItem = makeItem({
      id: "-1001:42",
      title: "TG Song",
      sourceKind: "telegram",
      trackInfo: {
        id: "-1001:42",
        title: "TG Song",
        artist: "TG Artist",
        streamUrl: "",
        source: "telegram",
        originalName: "tg.mp3",
        durationSecs: 125,
      },
    });
    let config = configWithMetadata(["artist", "duration"]);
    config = assignOptionalColumn(config, 0, "source");
    const { container } = render(
      <SongCard {...baseProps} item={telegramItem} columnsConfig={config} />,
    );
    expect(
      (await screen.findByTestId("song-card-metadata-line")).textContent,
    ).toBe("TG Artist · 2:05");
    expect(container.querySelector('[data-column="source"]')?.textContent).toBe(
      "drive.source_telegram",
    );
    expect(mockedFetch).not.toHaveBeenCalled();
  });

  it("Telegram rows show cached metadata in columns/metadata line without fetching", async () => {
    const { metadataCache } = await import("../../../utils/metadata/cache");
    metadataCache.set("-1001:42", {
      title: "TG Cached",
      artist: "TG Artist",
      duration: 125,
      durationEstimated: false,
      pictureData: null,
      pictureDataFull: null,
      v: 8,
      codec: "flac",
      videoWidth: 1920,
      videoHeight: 1080,
      hasSubtitle: true,
    });
    try {
      const telegramItem = makeItem({
        id: "-1001:42",
        title: "TG Song",
        sourceKind: "telegram",
        trackInfo: {
          id: "-1001:42",
          title: "TG Song",
          artist: "TG Artist",
          streamUrl: "",
          source: "telegram",
          originalName: "tg.mp3",
          durationSecs: 125,
        },
      });
      let config = configWithMetadata(["resolution", "subtitle"]);
      config = assignOptionalColumn(config, 0, "codec");
      const { container } = render(
        <SongCard {...baseProps} item={telegramItem} columnsConfig={config} />,
      );
      await waitFor(() => {
        expect(
          container.querySelector('[data-column="codec"]')?.textContent,
        ).toBe("flac");
      });
      const line = await screen.findByTestId("song-card-metadata-line");
      expect(line.textContent).toBe("1920×1080 · drive.meta_yes");
      expect(mockedFetch).not.toHaveBeenCalled();
    } finally {
      metadataCache.delete("-1001:42");
    }
  });

  it("memo comparator re-renders when config changes", async () => {
    mockedFetch.mockResolvedValue(
      metadata({ artist: "Artist A", genre: "Rock", duration: 125 }),
    );
    const item = makeItem();
    const { rerender } = render(
      <SongCard
        {...baseProps}
        item={item}
        columnsConfig={configWithMetadata(["artist"])}
      />,
    );
    await waitFor(() => {
      expect(screen.getByTestId("song-card-metadata-line").textContent).toBe(
        "Artist A",
      );
    });
    rerender(
      <SongCard
        {...baseProps}
        item={item}
        columnsConfig={assignOptionalColumn(
          configWithMetadata(["genre"]),
          0,
          "album",
        )}
      />,
    );
    await waitFor(() => {
      expect(screen.getByTestId("song-card-metadata-line").textContent).toBe(
        "Rock",
      );
    });
    expect(screen.queryByTestId("song-card-metadata")).toBeNull();
    expect(document.querySelector('[data-column="album"]')?.textContent).toBe(
      "—",
    );
  });
});

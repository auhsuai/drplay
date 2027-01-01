// @vitest-environment jsdom
import { mockedFetch, baseProps } from "./songCardTestUtils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { SongCard } from "./SongCard";
import { SongCardSubtitle } from "./SongCard/SongCardSubtitle";
import { DEFAULT_LIST_COLUMNS_CONFIG } from "../../../utils/listColumnsConfig";
import type { DriveItem, Track } from "../../../types";
import type { SongCardMeta } from "../hooks/useSongCardMetadata";

type WebSource = "hhpanda" | "sieutamphim" | "source3";

function makeWebItem(
  source: WebSource,
  artist: string,
  trackOver: Partial<Track> = {},
): DriveItem {
  const id = `${source}:show:1`;
  return {
    id,
    title: "Tập 1",
    isFolder: false,
    sourceKind: source,
    trackInfo: {
      id,
      title: "Tập 1",
      artist,
      streamUrl: "",
      source,
      originalName: "Tập 1.mp4",
      ...trackOver,
    },
  };
}

function loadedMeta(over: Partial<SongCardMeta> = {}): SongCardMeta {
  return {
    artist: null,
    duration: 125,
    durationEstimated: false,
    loaded: true,
    outcome: undefined,
    ...over,
  };
}

function renderSubtitle(
  item: DriveItem,
  meta: SongCardMeta = loadedMeta(),
  historyMetadata?: boolean,
) {
  return render(
    <SongCardSubtitle
      item={item}
      meta={meta}
      columnsConfig={DEFAULT_LIST_COLUMNS_CONFIG}
      filePath={undefined}
      needsLogin={false}
      historyMetadata={historyMetadata}
    />,
  );
}

const WEB_CASES: readonly (readonly [WebSource, string])[] = [
  ["hhpanda", "Vietsub • Thuyết Minh"],
  ["sieutamphim", "hx • kp"],
  ["source3", "KK - Vietsub"],
];

describe("SongCard web episode subtitle hides server/dạng phim", () => {
  beforeEach(() => {
    mockedFetch.mockReset();
    mockedFetch.mockResolvedValue({
      title: "Fetched Title",
      artist: "Fetched Artist",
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

  it.each(WEB_CASES)(
    "shows only the duration for %s rows (artist %s stays data-only)",
    (source, artist) => {
      const item = makeWebItem(source, artist);
      const { container } = renderSubtitle(item);
      expect(container.textContent).toBe("2:05");
      expect(container.textContent).not.toContain(artist);
      expect(container.textContent).not.toMatch(
        /Vietsub|Thuyết Minh|hx|kp|KK - /,
      );
      expect(item.trackInfo?.artist).toBe(artist);
    },
  );

  it("ignores a loaded metadata artist on web rows", () => {
    const item = makeWebItem("hhpanda", "Vietsub • Thuyết Minh");
    const { container } = renderSubtitle(
      item,
      loadedMeta({ artist: "Server Artist" }),
    );
    expect(container.textContent).toBe("2:05");
    expect(container.textContent).not.toContain("Server Artist");
    expect(container.textContent).not.toContain("Vietsub");
  });

  it("renders no subtitle line when a web row has no known duration", () => {
    const item = makeWebItem("source3", "KK - Vietsub");
    const { container } = renderSubtitle(item, loadedMeta({ duration: 0 }));
    expect(container.textContent).not.toContain("KK - Vietsub");
    expect(screen.queryByTestId("song-card-subtitle")).toBeNull();
  });

  it("keeps the history metadata line for web history rows without the server label", () => {
    const item = makeWebItem("hhpanda", "Vietsub • Thuyết Minh", {
      parentName: "Tên phim",
    });
    const { container } = renderSubtitle(
      item,
      loadedMeta({ artist: "Server Artist" }),
      true,
    );
    expect(container.textContent).toBe("Tên phim · drive.source_hhpanda");
    expect(container.textContent).not.toContain("Vietsub");
    expect(container.textContent).not.toContain("Server Artist");
  });

  it.each(WEB_CASES)(
    "keeps the full folder card and play path artist for %s rows",
    (source, artist) => {
      const onPlay = vi.fn();
      const item = makeWebItem(source, artist);
      const { container } = render(
        <SongCard {...baseProps} item={item} onPlay={onPlay} />,
      );
      expect(container.textContent).not.toContain(artist);
      fireEvent.click(container.querySelector(".cursor-pointer") as Element);
      expect(onPlay).toHaveBeenCalledTimes(1);
      expect((onPlay.mock.calls[0]?.[0] as Track).artist).toBe(artist);
    },
  );
});

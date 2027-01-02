// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { FullRecentView } from "./FullRecentView";
import { useDriveStore } from "../../../store/driveStore";
import en from "../../../locales/en/translation.json";
import type { Track } from "../../../types";

const mocks = vi.hoisted(() => ({
  rows: new Map<string, { name: string; parentId: string }>(),
  get: vi.fn(),
  driveApi: { deleteFile: vi.fn(), moveFile: vi.fn() },
  db: { files: { delete: vi.fn(), update: vi.fn() } },
  captureError: vi.fn(),
  showErrorToast: vi.fn(),
  getPlaylists: vi.fn(),
  addTrackToPlaylist: vi.fn(),
  getTrackMetadata: vi.fn(),
  getWatchPositions: vi.fn(),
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
    initReactI18next: { type: "3rdParty", init: () => undefined },
    useTranslation: () => ({
      t: (key: string, options?: Record<string, unknown> | string) => {
        let template = resolveKey(key);
        if (
          template === undefined &&
          typeof options === "object" &&
          typeof options.count === "number"
        ) {
          template = resolveKey(
            `${key}_${options.count === 1 ? "one" : "other"}`,
          );
        }
        if (template === undefined) {
          return typeof options === "string" ? options : key;
        }
        if (typeof options !== "object") return template;
        return template.replace(/\{\{(\w+)\}\}/g, (_m, name: string) => {
          const value = options[name];
          return typeof value === "string" || typeof value === "number"
            ? String(value)
            : "";
        });
      },
    }),
  };
});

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

vi.mock("../../../utils/streamPrefetcher", () => ({
  prefetchVisibleTracks: vi.fn(),
}));

vi.mock("../../../hooks/usePinnedIds", () => ({
  usePinnedIds: () => new Set<string>(),
}));

vi.mock("../../../utils/metadata", () => ({
  getTrackMetadata: mocks.getTrackMetadata,
}));

vi.mock("../../../utils/driveApi", () => mocks.driveApi);
vi.mock("../../../db/db", () => ({
  db: {
    files: {
      delete: mocks.db.files.delete,
      update: mocks.db.files.update,
      get: mocks.get,
    },
  },
}));
vi.mock("../../../utils/errorLog", () => ({
  captureError: mocks.captureError,
}));
vi.mock("../../../utils/simpleToast", () => ({
  showErrorToast: mocks.showErrorToast,
}));
vi.mock("../../../utils/playlists", () => ({
  getPlaylists: mocks.getPlaylists,
  addTrackToPlaylist: mocks.addTrackToPlaylist,
}));
vi.mock("../../../utils/history", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../../utils/history")>();
  return {
    ...actual,
    getWatchPositions: mocks.getWatchPositions,
  };
});

function makeTrack(
  id: string,
  title: string,
  parentId: string | undefined,
  viewDate: number,
): Track & { viewDate: number } {
  return {
    id,
    title,
    artist: "",
    streamUrl: "",
    originalName: `${title}.mp3`,
    viewDate,
    ...(parentId !== undefined ? { parentId } : {}),
  };
}

function rowContaining(text: string): HTMLElement {
  const heading = screen
    .getAllByRole("heading", { level: 3 })
    .find((candidate) => candidate.textContent === text);
  if (!heading) throw new Error(`heading "${text}" not found`);
  const row = heading.closest('[data-testid="song-card"]');
  if (row) return row as HTMLElement;
  // Real SongCard is memoized without a testid; use the row wrapper ancestor
  // that contains the heading and the card controls.
  const container = heading.closest(".relative.w-full");
  if (!container) throw new Error(`row for "${text}" not found`);
  return container as HTMLElement;
}

describe("FullRecentView search file path", () => {
  beforeEach(() => {
    localStorage.clear();
    mocks.rows.clear();
    mocks.get.mockReset();
    mocks.get.mockImplementation(([, id]: [string, string]) =>
      Promise.resolve(mocks.rows.get(id) ?? null),
    );
    mocks.getWatchPositions.mockResolvedValue(new Map());
    mocks.getPlaylists.mockResolvedValue([]);
    mocks.getTrackMetadata.mockReset();
    mocks.getTrackMetadata.mockResolvedValue({
      title: "Fetched Title",
      artist: "Artist A",
      duration: 125,
      durationEstimated: false,
      size: 1000,
      pictureData: null,
      pictureFormat: undefined,
    });
    mocks.rows.set("folder-1", { name: "Music", parentId: "root-1" });
    mocks.rows.set("folder-2", { name: "Bolero", parentId: "folder-1" });
    useDriveStore.setState({
      rootFolders: [{ id: "root-1", name: "My Drive", source: "google" }],
      appRootFolder: "root-1",
    });
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    useDriveStore.setState({ rootFolders: [], appRootFolder: null });
  });

  it("shows resolved folder path · source for Drive history rows and keeps sort order while searching", async () => {
    const recent = [
      makeTrack("t1", "Alpha", "folder-2", 3000),
      makeTrack("t2", "Beta", "missing", 1000),
      makeTrack("t3", "Gamma", "root-1", 2000),
    ];
    render(
      <FullRecentView
        recent={recent}
        onBack={vi.fn()}
        onPlay={vi.fn()}
        token="tok"
      />,
    );

    const headings = () =>
      screen
        .getAllByRole("heading", { level: 3 })
        .map((heading) => heading.textContent);
    expect(headings()).toEqual(["Alpha.mp3", "Gamma.mp3", "Beta.mp3"]);
    expect(screen.queryByTestId("song-card-file-path")).toBeNull();

    const searchInput = screen.getByPlaceholderText("Search…");
    fireEvent.change(searchInput, { target: { value: "a" } });

    expect(headings()).toEqual(["Alpha.mp3", "Gamma.mp3", "Beta.mp3"]);
    const alphaRow = rowContaining("Alpha.mp3");
    await waitFor(() => {
      expect(
        alphaRow.querySelector('[data-testid="song-card-metadata"]')
          ?.textContent,
      ).toBe("My Drive/Music/Bolero · Google Drive");
    });
    const alphaPath = alphaRow.querySelector<HTMLElement>(
      '[data-testid="song-card-history-path"]',
    );
    if (!alphaPath) throw new Error("expected resolved Alpha path");
    expect(alphaPath.getAttribute("title")).toBe("My Drive / Music / Bolero");
    expect(
      alphaRow.querySelector('[data-testid="song-card-file-path"]'),
    ).toBeNull();

    const gammaRow = rowContaining("Gamma.mp3");
    await waitFor(() => {
      expect(
        gammaRow.querySelector('[data-testid="song-card-metadata"]')
          ?.textContent,
      ).toBe("My Drive · Google Drive");
    });

    const betaRow = rowContaining("Beta.mp3");
    await waitFor(() => {
      expect(
        betaRow.querySelector('[data-testid="song-card-metadata"]')
          ?.textContent,
      ).toBe("Google Drive");
    });
    expect(
      betaRow.querySelector('[data-testid="song-card-folder-path"]'),
    ).toBeNull();
  });

  it("shows compact folder path metadata with full tooltip for Recently Added rows", async () => {
    mocks.rows.set("f1", { name: "Nhạc", parentId: "root-1" });
    mocks.rows.set("f2", { name: "FLAC", parentId: "f1" });
    mocks.rows.set("f3", { name: "Cigarettes After Sex", parentId: "f2" });
    mocks.rows.set("f4", { name: "Album", parentId: "f3" });
    mocks.rows.set("f5", { name: "Disc 1", parentId: "f4" });
    const fullPath =
      "My Drive / Nhạc / FLAC / Cigarettes After Sex / Album / Disc 1";
    render(
      <FullRecentView
        recent={[
          makeTrack("deep", "Deep Track", "f5", 3000),
          makeTrack("shallow", "Shallow Track", "f1", 2000),
        ]}
        title="Recently Added"
        onBack={vi.fn()}
        onPlay={vi.fn()}
        token="tok"
      />,
    );

    const deepRow = rowContaining("Deep Track.mp3");
    const deepPath = await waitFor(() => {
      const path = deepRow.querySelector<HTMLElement>(
        '[data-testid="song-card-folder-path"]',
      );
      if (!path) throw new Error("expected Recently Added path");
      return path;
    });
    expect(deepPath.textContent).toBe(
      "…/FLAC/Cigarettes After Sex/Album/Disc 1",
    );
    expect(deepPath.getAttribute("title")).toBe(fullPath);
    expect(deepPath.className).toContain("pr-2");
    expect(deepPath.querySelector('[dir="rtl"]')).not.toBeNull();
    expect(
      deepRow.querySelector('[data-testid="song-card-file-path"]'),
    ).toBeNull();

    const shallowRow = rowContaining("Shallow Track.mp3");
    await waitFor(() => {
      expect(
        shallowRow.querySelector('[data-testid="song-card-folder-path"]')
          ?.textContent,
      ).toBe("My Drive/Nhạc");
    });
  });
});

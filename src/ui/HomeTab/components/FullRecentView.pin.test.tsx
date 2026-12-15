// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { FullRecentView } from "./FullRecentView";
import en from "../../../locales/en/translation.json";
import type { RecentItem } from "../recentView";

const mocks = vi.hoisted(() => ({
  pinnedIds: new Set<string>(),
  driveApi: {
    deleteFile: vi.fn(),
    moveFile: vi.fn(),
  },
  db: {
    files: { delete: vi.fn(), update: vi.fn() },
  },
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
    initReactI18next: { type: "3rdParty", init: () => {} },
  };
});

vi.mock("../../../hooks/usePinnedIds", () => ({
  usePinnedIds: () => mocks.pinnedIds,
}));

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

vi.mock("../../../utils/metadata", () => ({
  getTrackMetadata: mocks.getTrackMetadata,
}));

vi.mock("../../../utils/driveApi", () => mocks.driveApi);
vi.mock("../../../db/db", () => ({ db: mocks.db }));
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

function makeTrack(id: string, title: string): RecentItem {
  return {
    id,
    title,
    artist: "",
    streamUrl: "",
    originalName: `${id}.mp3`,
    parentId: "parent-1",
    parentName: "Folder One",
  };
}

const RECENT = [makeTrack("a1", "Song A1"), makeTrack("a2", "Song A2")];

function renderView(title?: string) {
  return render(
    <FullRecentView
      recent={RECENT}
      onBack={vi.fn()}
      onPlay={vi.fn()}
      token="tok"
      {...(title === undefined ? {} : { title })}
    />,
  );
}

function cardContaining(text: string): HTMLElement {
  const card = screen.getByText(text).closest<HTMLElement>('[role="button"]');
  if (card === null) throw new Error(`missing card for ${text}`);
  return card;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.pinnedIds = new Set<string>();
  localStorage.clear();
  mocks.getWatchPositions.mockResolvedValue(new Map());
  mocks.getPlaylists.mockResolvedValue([]);
  mocks.getTrackMetadata.mockResolvedValue({
    title: "Fetched Title",
    artist: "Fetched Artist",
    pictureData: null,
    pictureFormat: undefined,
  });
});

afterEach(() => {
  cleanup();
});

describe.each([
  ["Recent Files", undefined],
  ["Recently Added", "Recently Added"],
] as const)("FullRecentView pin badges (%s)", (_viewName, title) => {
  it("shows a badge only on the pinned row and removes it when unpinned", () => {
    mocks.pinnedIds = new Set(["a1"]);
    const { rerender } = renderView(title);

    expect(
      within(cardContaining("a1.mp3")).getByTestId("pin-badge"),
    ).toBeTruthy();
    expect(
      within(cardContaining("a2.mp3")).queryByTestId("pin-badge"),
    ).toBeNull();

    mocks.pinnedIds = new Set<string>();
    rerender(
      <FullRecentView
        recent={RECENT}
        onBack={vi.fn()}
        onPlay={vi.fn()}
        token="tok"
        {...(title === undefined ? {} : { title })}
      />,
    );
    expect(screen.queryAllByTestId("pin-badge")).toHaveLength(0);
  });
});

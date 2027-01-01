// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import en from "../../../locales/en/translation.json";
import { FullRecentView } from "./FullRecentView";
import { db } from "../../../db/db";
import { useAuthStore } from "../../../store/authStore";
import { useDriveStore } from "../../../store/driveStore";
import { setHhpandaGateEnabled } from "../../../utils/hhpandaGate";
import type { Track } from "../../../types";

const ACCOUNT = "me@example.com";

const mocks = vi.hoisted(() => ({
  driveApi: { deleteFile: vi.fn(), moveFile: vi.fn() },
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

const SHOW_A = "vs3_1234567890abcdef12345678";
const SHOW_B = "vs3_bbbbbbbbbbbbbbbbbbbbbbbb";
const EP_A = "ve3_aaaaaaaaaaaaaaaaaaaaaaaa";
const EP_B = "ve3_bbbbbbbbbbbbbbbbbbbbbbbb";

function source3Track(
  showId: string,
  episodeId: string,
  displayName: string,
  viewDate: number,
): Track & { viewDate: number } {
  return {
    id: `source3:${showId}:${episodeId}`,
    title: displayName.replace(/\.mp4$/, ""),
    artist: "KK - Vietsub",
    streamUrl: "",
    source: "source3",
    originalName: displayName,
    parentName: "KK - Vietsub",
    viewDate,
    source3: {
      showId,
      episodeId,
      epKey: "1",
      serverKey: "kk:vietsub",
      serverLabel: "KK - Vietsub",
    },
  };
}

function rowContaining(text: string): HTMLElement {
  const heading = screen
    .getAllByRole("heading", { level: 3 })
    .find((candidate) => candidate.textContent === text);
  if (!heading) throw new Error(`heading "${text}" not found`);
  const row = heading.closest(".relative.w-full");
  if (!row) throw new Error(`row for "${text}" not found`);
  return row as HTMLElement;
}

describe("FullRecentView history metadata fallback", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    localStorage.clear();
    setHhpandaGateEnabled(true);
    await db.source3Shows.clear();
    mocks.getWatchPositions.mockResolvedValue(new Map());
    mocks.getPlaylists.mockResolvedValue([]);
    mocks.getTrackMetadata.mockResolvedValue({
      title: "Fetched Title",
      artist: "Server Artist",
      duration: 125,
      durationEstimated: false,
      size: 1000,
      pictureData: null,
      pictureFormat: undefined,
    });
    useAuthStore.setState({ activeAccountId: ACCOUNT });
    useDriveStore.setState({
      rootFolders: [{ id: "root-1", name: "My Drive", source: "google" }],
      appRootFolder: "root-1",
    });
  });

  afterEach(async () => {
    cleanup();
    localStorage.clear();
    await db.source3Shows.clear();
    useAuthStore.setState({ activeAccountId: null });
    useDriveStore.setState({ rootFolders: [], appRootFolder: null });
  });

  it("resolves old Rophim rows from Dexie source3Shows and falls back to the source label when missing", async () => {
    await db.source3Shows.put({
      accountId: ACCOUNT,
      slug: SHOW_A,
      title: "Dragon Ball",
      updatedAt: 1,
    });
    render(
      <FullRecentView
        recent={[
          source3Track(SHOW_A, EP_A, "Tập 1.mp4", 200),
          source3Track(SHOW_B, EP_B, "Tập 2.mp4", 100),
        ]}
        onBack={vi.fn()}
        onPlay={vi.fn()}
        token="tok"
      />,
    );

    const cachedRow = rowContaining("Tập 1.mp4");
    await waitFor(() => {
      expect(
        within(cachedRow).getByTestId("song-card-metadata").textContent,
      ).toBe("Dragon Ball · Rophim");
    });
    expect(
      within(cachedRow)
        .getByTestId("song-card-history-title")
        .getAttribute("title"),
    ).toBe("Dragon Ball");

    const uncachedRow = rowContaining("Tập 2.mp4");
    expect(
      within(uncachedRow).getByTestId("song-card-metadata").textContent,
    ).toBe("Rophim");
    expect(
      within(uncachedRow).queryByTestId("song-card-history-title"),
    ).toBeNull();
  });
});

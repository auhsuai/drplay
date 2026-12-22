// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LikedSongs } from "./LikedSongs";
import en from "../../locales/en/translation.json";
import { writeDisplayFilterQuery } from "../../utils/displayFilter";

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
      i18n: { language: "en" },
      t: (key: string, options?: Record<string, unknown> | string) => {
        const count = typeof options === "object" ? options.count : undefined;
        const pluralKey =
          typeof count === "number"
            ? `${key}_${count === 1 ? "one" : "other"}`
            : key;
        const value = resolveKey(pluralKey) ?? resolveKey(key) ?? key;
        if (typeof options === "object") {
          return value.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => {
            const replacement = options[name];
            return typeof replacement === "string" ||
              typeof replacement === "number"
              ? String(replacement)
              : "";
          });
        }
        return value;
      },
    }),
  };
});

vi.mock("lucide-react", () => {
  const Stub = () => null;
  return Object.fromEntries(
    ["Play", "Heart", "Music", "Pin"].map((name) => [name, Stub]),
  );
});

const pinMocks = vi.hoisted(() => ({ pinnedIds: new Set<string>() }));
vi.mock("../../hooks/usePinnedIds", () => ({
  usePinnedIds: () => pinMocks.pinnedIds,
}));

const mocks = vi.hoisted(() => ({
  getFavorites: vi.fn(),
  removeFavorite: vi.fn(),
  showErrorToast: vi.fn(),
  prefetchVisibleTracks: vi.fn(),
  getWatchPositions: vi.fn(),
}));
vi.mock("../../utils/favorites", () => ({
  getFavorites: mocks.getFavorites,
  removeFavorite: mocks.removeFavorite,
  FAVORITES_UPDATED_EVENT: "favorites-updated",
}));
vi.mock("../../utils/simpleToast", () => ({
  showErrorToast: mocks.showErrorToast,
}));
vi.mock("../../utils/streamPrefetcher", () => ({
  prefetchVisibleTracks: mocks.prefetchVisibleTracks,
}));
vi.mock("../../utils/history", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../utils/history")>();
  return { ...actual, getWatchPositions: mocks.getWatchPositions };
});
vi.mock("../components/MoreMenu", () => ({ MoreMenu: () => null }));
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: vi.fn(({ count }: { count: number }) => ({
    getVirtualItems: () =>
      Array.from({ length: count }, (_, i) => ({
        index: i,
        key: i,
        size: 64,
        start: i * 64,
      })),
    getTotalSize: () => count * 64,
    measureElement: vi.fn(),
    scrollToIndex: vi.fn(),
  })),
}));

const GOOD = {
  id: "good.flac",
  title: "Good Liked",
  artist: "Artist",
  streamUrl: "",
  originalName: "good.flac",
};
const BAD = {
  id: "bad.mp3",
  title: "Bad Liked",
  artist: "Artist",
  streamUrl: "",
  originalName: "bad.mp3",
};

describe("LikedSongs display filter", () => {
  beforeEach(() => {
    localStorage.clear();
    mocks.getWatchPositions.mockResolvedValue(new Map());
    mocks.getFavorites.mockResolvedValue([GOOD, BAD]);
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.clearAllMocks();
  });

  it("filters liked rows live and counts only visible items", async () => {
    render(<LikedSongs onPlay={vi.fn()} />);
    expect(await screen.findByText("Good Liked")).not.toBeNull();
    expect(screen.getByText("Bad Liked")).not.toBeNull();
    expect(screen.getAllByText("2 items").length).toBeGreaterThanOrEqual(1);

    act(() => {
      writeDisplayFilterQuery("type:flac");
    });

    await waitFor(() => {
      expect(screen.getByText("Good Liked")).not.toBeNull();
      expect(screen.queryByText("Bad Liked")).toBeNull();
      expect(screen.getAllByText("1 item").length).toBeGreaterThanOrEqual(1);
    });
    expect(document.body.textContent ?? "").not.toContain("Bad Liked");
    expect(document.body.textContent ?? "").not.toContain("2 items");

    act(() => {
      writeDisplayFilterQuery("");
    });
    await waitFor(() => {
      expect(screen.getByText("Bad Liked")).not.toBeNull();
    });
  });
});

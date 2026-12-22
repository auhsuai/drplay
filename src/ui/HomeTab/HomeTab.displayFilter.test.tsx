// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HomeTab } from "./HomeTab";
import { db, type DriveFile } from "../../db/db";
import type { Track } from "../../types";
import { writeDisplayFilterQuery } from "../../utils/displayFilter";
import en from "../../locales/en/translation.json";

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
      t: (key: string, fallback?: string) => resolveKey(key) ?? fallback ?? key,
    }),
  };
});

vi.mock("lucide-react", () => {
  const Stub = () => null;
  return Object.fromEntries(
    [
      "Clock",
      "Sparkles",
      "Folder",
      "Repeat",
      "PlusCircle",
      "ChevronRight",
      "Pin",
    ].map((name) => [name, Stub]),
  );
});

vi.mock("../../hooks/usePinnedIds", () => ({
  usePinnedIds: () => new Set<string>(),
}));
vi.mock("../../hooks/useResponsiveItems", () => ({
  useResponsiveItems: () => 5,
}));
vi.mock("../../utils/streamPrefetcher", () => ({
  prefetchVisibleTracks: vi.fn(),
}));
vi.mock("../../utils/errorLog", () => ({ captureError: vi.fn() }));
vi.mock("../../utils/simpleToast", () => ({
  showErrorToast: vi.fn(),
  showSuccessToast: vi.fn(),
}));

vi.mock("./useHomeData", () => ({
  useHomeData: () => ({
    recent: [
      {
        id: "good.flac",
        title: "Good Recent",
        artist: "Artist",
        streamUrl: "",
        originalName: "good.flac",
      },
      {
        id: "bad.mp3",
        title: "Bad Recent",
        artist: "Artist",
        streamUrl: "",
        originalName: "bad.mp3",
      },
    ],
    heavy: [
      {
        id: "good.flac",
        title: "Good Heavy",
        artist: "Artist",
        streamUrl: "",
        originalName: "good.flac",
      },
      {
        id: "bad.mp3",
        title: "Bad Heavy",
        artist: "Artist",
        streamUrl: "",
        originalName: "bad.mp3",
      },
    ],
    discover: [
      {
        id: "good.flac",
        title: "Good Discover",
        artist: "Artist",
        streamUrl: "",
        originalName: "good.flac",
      },
      {
        id: "bad.mp3",
        title: "Bad Discover",
        artist: "Artist",
        streamUrl: "",
        originalName: "bad.mp3",
      },
    ],
    mostVisitedFolders: [],
    recentlyAdded: [
      {
        id: "good.flac",
        title: "good.flac",
        artist: "",
        streamUrl: "",
        originalName: "good.flac",
      },
      {
        id: "bad.mp3",
        title: "bad.mp3",
        artist: "",
        streamUrl: "",
        originalName: "bad.mp3",
      },
    ],
    greeting: "Hello",
    subtitle: "Subtitle",
  }),
}));

vi.mock("./components/PremiumCard", () => ({
  PremiumCard: ({
    track,
    isOverlayBtn,
  }: {
    track: Track;
    isOverlayBtn?: boolean;
  }) => (
    <div
      data-testid={isOverlayBtn ? "premium-card-overlay" : "premium-card"}
      role="button"
      tabIndex={0}
    >
      {track.title}
    </div>
  ),
}));
vi.mock("./components/FullRecentView", () => ({
  FullRecentView: () => null,
}));

function file(id: string, name: string, mimeType: string): DriveFile {
  return {
    id,
    name,
    mimeType,
    parentId: "root",
    trashed: false,
    isFolder: false,
    userEmail: "default",
  };
}

describe("HomeTab display filter", () => {
  beforeEach(async () => {
    localStorage.clear();
    await db.files.clear();
    await db.files.bulkPut([
      file("good.flac", "good.flac", "audio/flac"),
      file("bad.mp3", "bad.mp3", "audio/mpeg"),
    ]);
  });

  afterEach(async () => {
    cleanup();
    localStorage.clear();
    await db.files.clear();
  });

  it("hides non-matching recent/heavy/discover/recently-added items live across sections", async () => {
    render(
      <HomeTab
        onPlay={vi.fn()}
        onOpenFolder={vi.fn()}
        token="tok-1"
        currentTrack={null}
      />,
    );
    expect(screen.getAllByText("Bad Recent").length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText("Bad Heavy").length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText("bad.mp3").length).toBeGreaterThanOrEqual(1);

    act(() => {
      writeDisplayFilterQuery("type:flac");
    });

    await waitFor(() => {
      expect(screen.getAllByText("Good Recent").length).toBeGreaterThanOrEqual(
        1,
      );
      expect(screen.queryAllByText("Bad Recent")).toHaveLength(0);
      expect(screen.queryAllByText("Bad Heavy")).toHaveLength(0);
      expect(screen.queryAllByText("Bad Discover")).toHaveLength(0);
      expect(screen.queryAllByText("bad.mp3")).toHaveLength(0);
      expect(screen.getAllByText("good.flac").length).toBeGreaterThanOrEqual(1);
    });
    expect(document.body.textContent ?? "").not.toContain("Bad Recent");
    expect(document.querySelector('[data-testid*="hidden"]')).toBeNull();

    act(() => {
      writeDisplayFilterQuery("");
    });
    await waitFor(() => {
      expect(screen.getAllByText("Bad Recent").length).toBeGreaterThanOrEqual(
        1,
      );
    });
  });
});

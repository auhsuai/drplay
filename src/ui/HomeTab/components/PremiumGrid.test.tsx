// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { PremiumGrid } from "./PremiumGrid";
import type { Track } from "../../../types";

const mocks = vi.hoisted(() => ({
  pinnedIds: new Set<string>(),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

vi.mock("../../../hooks/usePinnedIds", () => ({
  usePinnedIds: () => mocks.pinnedIds,
}));

vi.mock("../../../hooks/useTrackMetadata", () => ({
  useTrackMetadata: () => ({
    coverUrl: null,
    setCoverUrl: vi.fn(),
  }),
  TRACK_METADATA_DEBOUNCE_MS: 150,
}));

vi.mock("../../../utils/metadata", () => ({
  UNKNOWN_ARTIST: "Unknown Artist",
  getTrackMetadata: vi.fn(),
}));

function makeTrack(id: string): Track {
  return {
    id,
    title: `Track ${id}`,
    artist: "Artist",
    streamUrl: "",
  };
}

const ITEMS = [makeTrack("a1"), makeTrack("a2")];

function cardContaining(text: string): HTMLElement {
  const card = screen.getByText(text).closest<HTMLElement>('[role="button"]');
  if (card === null) throw new Error(`missing card for ${text}`);
  return card;
}

function renderGrid() {
  return render(<PremiumGrid items={ITEMS} onPlay={vi.fn()} token="tok" />);
}

beforeEach(() => {
  mocks.pinnedIds = new Set<string>();
});

afterEach(() => {
  cleanup();
});

describe("PremiumGrid pin badges", () => {
  it("passes one list-level pinned set to the pinned card only", () => {
    mocks.pinnedIds = new Set(["a1"]);
    renderGrid();

    expect(
      within(cardContaining("Track a1")).getByTestId("pin-badge"),
    ).toBeTruthy();
    expect(
      within(cardContaining("Track a2")).queryByTestId("pin-badge"),
    ).toBeNull();
  });

  it("drops every badge when the pinned set becomes empty", () => {
    mocks.pinnedIds = new Set(["a1", "a2"]);
    const { rerender } = renderGrid();
    expect(screen.getAllByTestId("pin-badge")).toHaveLength(2);

    mocks.pinnedIds = new Set<string>();
    rerender(<PremiumGrid items={ITEMS} onPlay={vi.fn()} token="tok" />);
    expect(screen.queryAllByTestId("pin-badge")).toHaveLength(0);
  });
});

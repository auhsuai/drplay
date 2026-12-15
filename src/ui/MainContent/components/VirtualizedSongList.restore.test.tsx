// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, cleanup, act } from "@testing-library/react";
import type { DriveItem } from "../../../types";
import { VirtualizedSongList } from "./VirtualizedSongList";

// The restore path is only real if the ACTUAL virtualizer accepts the options
// this list hands it: initialOffset + initialMeasurementsCache are consumed on
// the first measurement pass, and takeSnapshot() is what survives the unmount
// (virtual-core index.d.ts:72,78,188). The other suites mock the virtualizer to
// assert the wiring; this one exercises the library itself, in jsdom, with a
// stub scroll element (no layout).
//
// jsdom has no layout: every element measures 0x0, so the list is driven
// through its public props/imperative handle rather than pixel assertions.

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string) => k }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

vi.mock("../../../hooks/usePinnedIds", () => ({
  usePinnedIds: () => new Set<string>(),
}));

vi.mock("../hooks/useSongCardMetadata", () => ({
  useSongCardMetadata: ({ item }: { item: DriveItem }) => ({
    meta: {
      title: item.title,
      artist: null,
      duration: 0,
      durationEstimated: false,
      loaded: false,
    },
    coverUrl: null,
    clearCover: vi.fn(),
  }),
}));

function makeItems(count: number): DriveItem[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `id${String(index)}`,
    title: `Song ${String(index)}`,
    isFolder: false,
    trackInfo: {
      id: `id${String(index)}`,
      title: `Song ${String(index)}`,
      artist: "",
      streamUrl: "",
      size: 1000,
      originalName: `song${String(index)}.mp3`,
    },
  }));
}

// Minimal scroll element: the virtualizer reads scrollTop/scrollHeight/
// clientHeight and calls scrollTo. Layout-free, so the numbers are ours.
function makeScrollElement(): HTMLElement {
  const element = document.createElement("div");
  Object.defineProperty(element, "scrollHeight", {
    configurable: true,
    get: () => 5000,
  });
  Object.defineProperty(element, "clientHeight", {
    configurable: true,
    get: () => 800,
  });
  element.scrollTo = vi.fn(({ top }: ScrollToOptions) => {
    if (typeof top === "number") element.scrollTop = top;
  }) as unknown as typeof element.scrollTo;
  document.body.appendChild(element);
  return element;
}

const scrollElementRef: React.RefObject<HTMLElement | null> = { current: null };

function baseProps(items: DriveItem[]) {
  return {
    items,
    scrollElementRef,
    onPlay: vi.fn(),
    onOpenFolder: vi.fn(),
    token: "tok",
    currentFolderId: "root",
    currentFolderName: "Root",
    folderHistory: [] as { id: string; name: string }[],
    highlightedFileId: null,
    currentTrackId: undefined,
    onRefresh: vi.fn(),
    isSelectionMode: false,
    selectedIds: new Set<string>(),
    onToggleSelection: vi.fn(),
    onEnableSelectionMode: vi.fn(),
    onBulkMoveClick: vi.fn(),
    onBulkDeleteClick: vi.fn(),
  };
}

describe("VirtualizedSongList restore against the REAL virtualizer", () => {
  let element: HTMLElement;

  beforeEach(() => {
    element = makeScrollElement();
    scrollElementRef.current = element;
  });

  afterEach(() => {
    cleanup();
    element.remove();
    scrollElementRef.current = null;
  });

  it("applies initialOffset on mount instead of resetting the container to 0", () => {
    render(
      <VirtualizedSongList
        {...baseProps(makeItems(50))}
        restorePosition={{ offset: 1200, snapshot: [] }}
      />,
    );

    // _willUpdate calls _scrollToOffset(getScrollOffset()) on mount, and
    // getScrollOffset() resolves to initialOffset — so the container really
    // moves, without the list writing scrollTop itself.
    expect(element.scrollTop).toBe(1200);
  });

  it("leaves the container at 0 when nothing is restored", () => {
    render(<VirtualizedSongList {...baseProps(makeItems(50))} />);
    expect(element.scrollTop).toBe(0);
  });

  it("reports a position that round-trips through initialMeasurementsCache", () => {
    const onPositionChange = vi.fn();
    const view = render(
      <VirtualizedSongList
        {...baseProps(makeItems(50))}
        onPositionChange={onPositionChange}
      />,
    );

    // A real scroll: the virtualizer observes the offset it was given.
    act(() => {
      element.scrollTop = 900;
      element.dispatchEvent(new Event("scroll"));
    });

    // Unmount flushes the position synchronously (the debounce is bypassed).
    view.unmount();

    expect(onPositionChange).toHaveBeenCalled();
    const calls = onPositionChange.mock.calls as [
      { offset: number; snapshot: unknown[] },
    ][];
    const last = calls[calls.length - 1]?.[0];
    expect(last?.offset).toBe(900);
    // takeSnapshot() only includes MEASURED rows; jsdom measures nothing, so
    // the list is allowed to be empty — the assertion is that the shape is
    // usable as initialMeasurementsCache (an array), never undefined.
    expect(Array.isArray(last?.snapshot)).toBe(true);
  });
});

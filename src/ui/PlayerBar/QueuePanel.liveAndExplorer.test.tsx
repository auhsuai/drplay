// @vitest-environment jsdom
import { makeTrack, renderPanel, rowFor } from "./queuePanelTestUtils";
import { act, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Track } from "../../types";
import { usePlayerStore } from "../../store/playerStore";
import en from "../../locales/en/translation.json";

describe("QueuePanel live regions (WCAG 4.1.3)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("search announce số kết quả sau debounce 400ms vào vùng role=status sr-only", () => {
    renderPanel();

    const status = screen.getByTestId("queue-search-status");
    expect(status.getAttribute("role")).toBe("status");
    expect(status.getAttribute("aria-live")).toBe("polite");
    expect(status.getAttribute("aria-atomic")).toBe("true");
    expect(status.className).toContain("sr-only");
    expect(status.textContent).toBe("");

    fireEvent.change(screen.getByPlaceholderText(en.queue.search_placeholder), {
      target: { value: "t1" },
    });
    // Debounce chưa hết → không announce từng ký tự.
    expect(status.textContent).toBe("");

    act(() => {
      vi.advanceTimersByTime(400);
    });

    expect(status.textContent).toBe("1 result");
  });

  it("search không khớp → announce no_results sau debounce", () => {
    renderPanel();

    fireEvent.change(screen.getByPlaceholderText(en.queue.search_placeholder), {
      target: { value: "zzz" },
    });
    act(() => {
      vi.advanceTimersByTime(400);
    });

    expect(screen.getByTestId("queue-search-status").textContent).toBe(
      en.queue.no_results,
    );
  });

  it("count selected trong toolbar là role=status aria-atomic, text đổi theo toggle", () => {
    renderPanel();
    fireEvent.click(
      screen.getByRole("button", { name: en.queue.select_multiple }),
    );

    const toolbar = screen.getByTestId("queue-selection-toolbar");
    const count = within(toolbar).getByRole("status");
    expect(count.getAttribute("aria-atomic")).toBe("true");
    expect(count.textContent).toBe("0 selected");

    fireEvent.click(screen.getByRole("checkbox", { name: "Song t1" }));
    expect(within(toolbar).getByRole("status").textContent).toBe("1 selected");
  });
});


// Slice 3 — Explorer gestures on the queue rows. The playing row is not a
// control (unchanged), so it never appears in a range: the range is computed
// over the visible track rows only.
describe("QueuePanel Explorer Shift/Ctrl selection", () => {
  const A = makeTrack("a");
  const B = makeTrack("b");
  const C = makeTrack("c");
  const D = makeTrack("d");
  const E = makeTrack("e");
  const ALL = [A, B, C, D, E];

  function seedRangeQueue(current: Track | null): void {
    usePlayerStore.setState({
      playbackQueue: ALL,
      originalQueue: ALL,
      currentTrack: current,
      playMode: "normal",
    });
  }

  function checkboxFor(title: string): HTMLInputElement {
    return within(rowFor(title)).getByRole("checkbox");
  }

  function clickRow(
    title: string,
    init: { ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean } = {},
  ): void {
    fireEvent.click(screen.getByText(title), init);
  }

  function enterSelectionMode(): void {
    fireEvent.click(
      screen.getByRole("button", { name: en.queue.select_multiple }),
    );
  }

  function checkedTitles(): string[] {
    return ["Song a", "Song b", "Song c", "Song d", "Song e"].filter(
      (title) => {
        const box = screen.queryByRole("checkbox", { name: title });
        return box !== null && (box as HTMLInputElement).checked;
      },
    );
  }

  beforeEach(() => {
    seedRangeQueue(null);
  });

  it("outside selection mode a plain row click still selects/plays the track", () => {
    const { props } = renderPanel();

    clickRow("Song c");

    expect(props.onSelectTrack).toHaveBeenCalledWith(C);
  });

  it("outside selection mode Ctrl+click enters selection mode with only that row and does not play", () => {
    const { props } = renderPanel();

    clickRow("Song b", { ctrlKey: true });

    expect(props.onSelectTrack).not.toHaveBeenCalled();
    expect(checkedTitles()).toEqual(["Song b"]);
    expect(screen.getByTestId("queue-selection-toolbar")).not.toBeNull();
  });

  it("outside selection mode Shift+click enters selection mode with only that row", () => {
    const { props } = renderPanel();

    clickRow("Song d", { shiftKey: true });

    expect(props.onSelectTrack).not.toHaveBeenCalled();
    expect(checkedTitles()).toEqual(["Song d"]);
  });

  it("inside selection mode a plain row click replaces the selection with that row", () => {
    renderPanel();
    enterSelectionMode();

    clickRow("Song a");
    clickRow("Song c");

    expect(checkedTitles()).toEqual(["Song c"]);
  });

  it("inside selection mode Ctrl+click toggles one row and keeps the others", () => {
    renderPanel();
    enterSelectionMode();
    clickRow("Song a");

    clickRow("Song c", { ctrlKey: true });
    expect(checkedTitles()).toEqual(["Song a", "Song c"]);

    clickRow("Song c", { ctrlKey: true });
    expect(checkedTitles()).toEqual(["Song a"]);
  });

  it("Shift+click spans the forward range and a second Shift recomputes from the same anchor", () => {
    renderPanel();
    enterSelectionMode();
    clickRow("Song a");

    clickRow("Song d", { shiftKey: true });
    expect(checkedTitles()).toEqual(["Song a", "Song b", "Song c", "Song d"]);

    clickRow("Song b", { shiftKey: true });
    expect(checkedTitles()).toEqual(["Song a", "Song b"]);
  });

  it("Shift+click spans a backward range when the anchor sits below the clicked row", () => {
    renderPanel();
    enterSelectionMode();
    clickRow("Song d");

    clickRow("Song b", { shiftKey: true });

    expect(checkedTitles()).toEqual(["Song b", "Song c", "Song d"]);
  });

  it("Ctrl+Shift+click adds the range and keeps rows outside it selected", () => {
    renderPanel();
    enterSelectionMode();
    clickRow("Song c");
    clickRow("Song d", { shiftKey: true }); // {c,d}, anchor c
    clickRow("Song a", { ctrlKey: true }); // {a,c,d}, anchor a

    clickRow("Song b", { ctrlKey: true, shiftKey: true });

    expect(checkedTitles()).toEqual(["Song a", "Song b", "Song c", "Song d"]);
    expect(checkboxFor("Song e").checked).toBe(false);
  });

  it("the playing row stays unselectable and is excluded from a range that spans it", () => {
    seedRangeQueue(C);
    renderPanel();
    enterSelectionMode();

    // The current row renders no checkbox at all.
    expect(screen.getAllByRole("checkbox")).toHaveLength(4);

    fireEvent.click(checkboxFor("Song a"));
    clickRow("Song e", { shiftKey: true });

    expect(screen.getByText("4 selected")).toBeTruthy();
    expect(checkedTitles()).toEqual(["Song a", "Song b", "Song d", "Song e"]);

    // A click on the playing row keeps being a no-op.
    clickRow("Song c", { ctrlKey: true });
    expect(screen.getByText("4 selected")).toBeTruthy();
  });

  it("Shift+mousedown cancels the text-selection default", () => {
    renderPanel();

    expect(
      fireEvent.mouseDown(screen.getByText("Song b"), { shiftKey: true }),
    ).toBe(false);
    expect(fireEvent.mouseDown(screen.getByText("Song b"))).toBe(true);
  });

  // Bug regression: entering selection mode with the toolbar + ticking a row
  // must anchor that row, or the first Shift+click degrades to single select.
  it("checkbox entry anchors the ticked row: Shift+click then spans A..E", () => {
    renderPanel();
    enterSelectionMode();

    fireEvent.click(checkboxFor("Song a"));
    clickRow("Song e", { shiftKey: true });

    expect(checkedTitles()).toEqual([
      "Song a",
      "Song b",
      "Song c",
      "Song d",
      "Song e",
    ]);
  });

  it("queue change prunes the selection and clears a dead anchor (next Shift degrades to one row)", () => {
    renderPanel();
    enterSelectionMode();
    fireEvent.click(checkboxFor("Song a"));

    act(() => {
      usePlayerStore.setState({
        playbackQueue: [B, C, D, E],
        originalQueue: [B, C, D, E],
        currentTrack: null,
      });
    });

    expect(screen.getByText("0 selected")).toBeTruthy();

    clickRow("Song e", { shiftKey: true });

    expect(checkedTitles()).toEqual(["Song e"]);
  });
});

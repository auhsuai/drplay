// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const toastMock = vi.hoisted(() => ({
  showErrorToast: vi.fn(),
  showInfoToast: vi.fn(),
}));
vi.mock("../../utils/simpleToast", () => toastMock);
vi.mock("../../utils/errorLog", () => ({
  captureError: vi.fn().mockResolvedValue(undefined),
}));

import { AudioEditorScreen } from "./AudioEditorScreen";
import { readState, dispatchKey, installLanes, pointerDown, pointerUp, click, selectClipByHeader, installRuler, dragTimeRange } from "./AudioEditorEdit.testUtils";

describe("AudioEditorScreen clip editing (phase 3)", () => {
  beforeEach(() => {
    localStorage.clear();
    toastMock.showErrorToast.mockReset();
    toastMock.showInfoToast.mockReset();
    HTMLElement.prototype.setPointerCapture = vi.fn();
    HTMLElement.prototype.releasePointerCapture = vi.fn();
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });
  it("selects clips by header click, double-click body, shift range, and ctrl toggle", () => {
    render(<AudioEditorScreen />);
    const lanes = installLanes();
    expect(screen.getByTestId("editor-ruler-playhead")).toBeInTheDocument();

    selectClipByHeader(lanes, 100);
    expect(readState().selectedClipIds).toEqual(["271_dub-1"]);
    expect(lanes).toHaveAttribute("data-selected-clips", "271_dub-1");

    // Ctrl+click toggles individual clips.
    pointerDown(lanes, 600, 12, { ctrlKey: true });
    pointerUp(lanes, 600, 12);
    expect(readState().selectedClipIds).toEqual(["271_dub-1", "al_271"]);
    pointerDown(lanes, 600, 12, { ctrlKey: true });
    pointerUp(lanes, 600, 12);
    expect(readState().selectedClipIds).toEqual(["271_dub-1"]);

    // Shift+click selects the clip range on the same track.
    pointerDown(lanes, 600, 12, { shiftKey: true });
    pointerUp(lanes, 600, 12);
    expect(readState().selectedClipIds).toEqual(["271_dub-1", "al_271"]);

    // Double-click body selects that clip.
    fireEvent.doubleClick(lanes, { clientX: 200, clientY: 150 });
    expect(readState().selectedClipIds).toEqual(["272_dub-1"]);
  });

  it("selects the same time range across tracks passed by dragging downward", () => {
    render(<AudioEditorScreen />);
    const lanes = installLanes();
    pointerDown(lanes, 60, 60);
    fireEvent.pointerMove(lanes, { pointerId: 1, clientX: 180, clientY: 150 });
    pointerUp(lanes, 180, 150);
    expect(readState().selection).toEqual({
      startFrame: "36000",
      endFrame: "108000",
      trackIds: ["271_dub", "272_dub"],
    });
  });

  it("clears time selection on left-click outside it and moves the playhead to the clicked frame", () => {
    render(<AudioEditorScreen />);
    const lanes = installLanes();
    dragTimeRange(lanes, 60, 180, 60);
    expect(readState().selection).toEqual({
      startFrame: "36000",
      endFrame: "108000",
      trackIds: ["271_dub"],
    });
    const playhead = screen.getByTestId("editor-playhead-frame");
    expect(playhead).toHaveTextContent("86400");

    // Click empty lane beyond the clip: selection clears and playhead seeks.
    click(lanes, 500, 60);
    expect(readState().selection).toBeNull();
    expect(playhead).toHaveTextContent("300000");

    // Same time range on another track is outside the selected tracks.
    dragTimeRange(lanes, 60, 180, 60);
    click(lanes, 120, 150);
    expect(readState().selection).toBeNull();
    expect(playhead).toHaveTextContent("72000");
  });

  it("clears time selection on ruler click and seeks to the clicked frame", () => {
    render(<AudioEditorScreen />);
    const lanes = installLanes();
    const ruler = installRuler();
    dragTimeRange(lanes, 60, 180, 60);
    expect(readState().selection).not.toBeNull();
    const playhead = screen.getByTestId("editor-playhead-frame");
    expect(playhead).toHaveTextContent("86400");

    fireEvent.pointerDown(ruler, {
      button: 0,
      pointerId: 2,
      clientX: 240,
      clientY: 8,
    });
    expect(readState().selection).toBeNull();
    expect(playhead).toHaveTextContent("144000");
  });

  it("keeps selection when clicking inside it and replaces it when dragging a new range", () => {
    render(<AudioEditorScreen />);
    const lanes = installLanes();
    dragTimeRange(lanes, 60, 180, 60);
    expect(readState().selection).toEqual({
      startFrame: "36000",
      endFrame: "108000",
      trackIds: ["271_dub"],
    });

    click(lanes, 120, 60);
    expect(readState().selection).toEqual({
      startFrame: "36000",
      endFrame: "108000",
      trackIds: ["271_dub"],
    });
    expect(screen.getByTestId("editor-playhead-frame")).toHaveTextContent(
      "72000",
    );

    dragTimeRange(lanes, 120, 300, 60);
    expect(readState().selection).toEqual({
      startFrame: "72000",
      endFrame: "180000",
      trackIds: ["271_dub"],
    });
  });

  it("clears selection on right-click outside without suppressing the context menu and keeps it inside", () => {
    render(<AudioEditorScreen />);
    const lanes = installLanes();
    const ruler = installRuler();
    dragTimeRange(lanes, 60, 180, 60);
    const playhead = screen.getByTestId("editor-playhead-frame");
    expect(playhead).toHaveTextContent("86400");

    const insideNotCanceled = fireEvent.contextMenu(lanes, {
      clientX: 120,
      clientY: 60,
      button: 2,
    });
    expect(insideNotCanceled).toBe(true);
    expect(readState().selection).toEqual({
      startFrame: "36000",
      endFrame: "108000",
      trackIds: ["271_dub"],
    });
    expect(playhead).toHaveTextContent("86400");

    const outsideNotCanceled = fireEvent.contextMenu(lanes, {
      clientX: 300,
      clientY: 60,
      button: 2,
    });
    expect(outsideNotCanceled).toBe(true);
    expect(readState().selection).toBeNull();
    expect(playhead).toHaveTextContent("86400");

    dragTimeRange(lanes, 60, 180, 60);
    const rulerNotCanceled = fireEvent.contextMenu(ruler, {
      clientX: 240,
      clientY: 8,
      button: 2,
    });
    expect(rulerNotCanceled).toBe(true);
    expect(readState().selection).toBeNull();
    expect(playhead).toHaveTextContent("86400");
  });

  it("clears time selection on Escape without moving playhead and ignores focused inputs", () => {
    render(<AudioEditorScreen />);
    const lanes = installLanes();
    dragTimeRange(lanes, 60, 180, 60);
    const selection = {
      startFrame: "36000",
      endFrame: "108000",
      trackIds: ["271_dub"],
    };
    const playhead = screen.getByTestId("editor-playhead-frame");
    expect(playhead).toHaveTextContent("86400");

    const slider = screen.getByRole("slider", { name: "Volume 271_dub" });
    slider.focus();
    fireEvent.keyDown(slider, { key: "Escape", bubbles: true });
    expect(readState().selection).toEqual(selection);

    slider.blur();
    dispatchKey("Escape");
    expect(readState().selection).toBeNull();
    expect(playhead).toHaveTextContent("86400");
  });

  it("clears time selection when selecting a clip by header click or double-clicking its body", () => {
    render(<AudioEditorScreen />);
    const lanes = installLanes();
    dragTimeRange(lanes, 60, 180, 60);
    selectClipByHeader(lanes, 100, 108);
    expect(readState().selection).toBeNull();
    expect(readState().selectedClipIds).toEqual(["272_dub-1"]);

    dragTimeRange(lanes, 60, 180, 60);
    fireEvent.doubleClick(lanes, { clientX: 200, clientY: 150 });
    expect(readState().selection).toBeNull();
    expect(readState().selectedClipIds).toEqual(["272_dub-1"]);
  });
});

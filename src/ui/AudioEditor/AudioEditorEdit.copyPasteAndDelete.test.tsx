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
import { readState, dispatchKey, installLanes, pointerDown, pointerUp, selectClipByHeader, dragTimeRange } from "./AudioEditorEdit.testUtils";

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
  it("supports select-all, delete, undo/redo across edit commands", () => {
    render(<AudioEditorScreen />);
    installLanes();
    dispatchKey("a", { ctrlKey: true });
    expect(readState().selectedClipIds).toHaveLength(4);
    dispatchKey("Delete");
    expect(readState().clips).toHaveLength(0);
    dispatchKey("z", { ctrlKey: true });
    expect(readState().clips).toHaveLength(4);
    dispatchKey("z", { ctrlKey: true, shiftKey: true });
    expect(readState().clips).toHaveLength(0);
    dispatchKey("z", { ctrlKey: true });
    const restored = readState();
    expect(restored.clips).toHaveLength(4);
    expect(restored.clips.find((c) => c.id === "271_dub-1")).toMatchObject({
      startFrame: "0",
      durationFrames: "288000",
      offsetFrames: "0",
    });
  });

  it("copies EDL slices and pastes onto another track at the playhead", () => {
    render(<AudioEditorScreen />);
    const lanes = installLanes();
    selectClipByHeader(lanes, 100);
    dispatchKey("c", { ctrlKey: true });
    // Select track 272_dub from its panel without moving the playhead.
    const track272 = screen.getByTestId("editor-track-272_dub");
    const selectButton = track272.querySelector("button");
    expect(selectButton).not.toBeNull();
    if (selectButton) fireEvent.click(selectButton);
    expect(readState().selectedTrackId).toBe("272_dub");
    dispatchKey("v", { ctrlKey: true });
    const state = readState();
    const pasted = state.clips.find(
      (c) => c.trackId === "272_dub" && c.startFrame === "86400",
    );
    expect(pasted).toBeDefined();
    expect(pasted?.sourceName).toBe("271_dub");
    expect(pasted?.durationFrames).toBe("288000");
    expect(pasted?.offsetFrames).toBe("0");
    expect(state.selectedClipIds).toContain(pasted?.id);
    dispatchKey("z", { ctrlKey: true });
    const undone = readState();
    expect(undone.clips.find((c) => c.id === "272_dub-1")).toBeDefined();
    expect(undone.clips).toHaveLength(4);
  });

  it("cuts selection to clipboard leaving a gap, and pastes it back", () => {
    render(<AudioEditorScreen />);
    const lanes = installLanes();
    // Drag a time range inside 271_dub-1: 60px..180px => 36000..108000.
    pointerDown(lanes, 60, 60);
    fireEvent.pointerMove(lanes, { pointerId: 1, clientX: 180, clientY: 60 });
    pointerUp(lanes, 180, 60);
    expect(readState().selection).toEqual({
      startFrame: "36000",
      endFrame: "108000",
      trackIds: ["271_dub"],
    });
    dispatchKey("x", { ctrlKey: true });
    let state = readState();
    expect(state.selection).toBeNull();
    expect(state.clips).toHaveLength(5);
    const leftPiece = state.clips.find(
      (c) => c.id === "271_dub-1" && c.startFrame === "0",
    );
    const rightPiece = state.clips.find(
      (c) => c.trackId === "271_dub" && c.startFrame === "108000",
    );
    expect(leftPiece?.durationFrames).toBe("36000");
    expect(rightPiece?.durationFrames).toBe("180000");
    expect(rightPiece?.offsetFrames).toBe("108000");

    // Paste the cut slice at the playhead (86400) on the selected track.
    dispatchKey("v", { ctrlKey: true });
    state = readState();
    const pasted = state.clips.find(
      (c) => c.trackId === "271_dub" && c.startFrame === "86400",
    );
    expect(pasted).toBeDefined();
    expect(pasted?.durationFrames).toBe("72000");
    expect(pasted?.offsetFrames).toBe("36000");
    // Undo paste then undo cut restores the original clip.
    dispatchKey("z", { ctrlKey: true });
    dispatchKey("z", { ctrlKey: true });
    const restored = readState();
    expect(restored.clips).toHaveLength(4);
    expect(
      restored.clips.find(
        (c) => c.id === "271_dub-1" && c.durationFrames === "288000",
      ),
    ).toBeDefined();
  });

  it("implements ripple delete, silence, trim-to-selection and duplicate", () => {
    render(<AudioEditorScreen />);
    const lanes = installLanes();
    const dragRange = () => {
      pointerDown(lanes, 60, 60);
      fireEvent.pointerMove(lanes, { pointerId: 1, clientX: 180, clientY: 60 });
      pointerUp(lanes, 180, 60);
    };
    dragRange();
    dispatchKey("Delete");
    expect(readState().selection).toBeNull();
    expect(
      readState().clips.find(
        (c) => c.trackId === "271_dub" && c.startFrame === "108000",
      )?.durationFrames,
    ).toBe("180000");
    dispatchKey("z", { ctrlKey: true });

    dragRange();
    dispatchKey("Delete", { shiftKey: true });
    const ripple = readState();
    expect(ripple.selection).toBeNull();
    const right = ripple.clips.find(
      (c) => c.trackId === "271_dub" && c.startFrame === "36000",
    );
    expect(right?.durationFrames).toBe("180000");
    expect(right?.offsetFrames).toBe("108000");
    // Later clip on the same track shifted left by 72000 frames.
    expect(ripple.clips.find((c) => c.id === "al_271")?.startFrame).toBe(
      "244800",
    );
    dispatchKey("z", { ctrlKey: true });

    dragRange();
    dispatchKey("l", { ctrlKey: true });
    const silenced = readState();
    expect(silenced.selection).toBeNull();
    expect(
      silenced.clips.some(
        (c) => c.trackId === "271_dub" && c.startFrame === "108000",
      ),
    ).toBe(true);
    expect(silenced.clips.find((c) => c.id === "al_271")?.startFrame).toBe(
      "316800",
    );
    dispatchKey("z", { ctrlKey: true });

    dragRange();
    dispatchKey("t", { ctrlKey: true });
    const trimmed = readState();
    expect(trimmed.clips).toHaveLength(3); // only 1 clip on 271_dub + 2 other tracks
    expect(trimmed.clips.find((c) => c.trackId === "271_dub")).toMatchObject({
      startFrame: "36000",
      durationFrames: "72000",
      offsetFrames: "36000",
    });
    dispatchKey("z", { ctrlKey: true });

    selectClipByHeader(lanes, 100);
    dispatchKey("d", { ctrlKey: true });
    const duplicated = readState();
    expect(duplicated.clips).toHaveLength(5);
    const clone = duplicated.clips.find(
      (c) => c.trackId === "271_dub" && c.startFrame === "288000",
    );
    expect(clone?.durationFrames).toBe("288000");
    expect(duplicated.clips.find((c) => c.id === "al_271")?.startFrame).toBe(
      "604800",
    );
    expect(duplicated.selectedClipIds).toEqual([clone?.id]);
  });

  it("copies the selected range, deletes it without ghost selection, and pastes exact slices", () => {
    render(<AudioEditorScreen />);
    const lanes = installLanes();
    dragTimeRange(lanes, 60, 180, 60);
    dispatchKey("c", { ctrlKey: true });
    dispatchKey("Delete");
    let state = readState();
    expect(state.selection).toBeNull();
    expect(
      state.clips.find((c) => c.id === "271_dub-1" && c.startFrame === "0")
        ?.durationFrames,
    ).toBe("36000");
    expect(
      state.clips.find(
        (c) => c.trackId === "271_dub" && c.startFrame === "108000",
      )?.durationFrames,
    ).toBe("180000");

    dispatchKey("v", { ctrlKey: true });
    state = readState();
    const pasted = state.clips.find(
      (c) => c.trackId === "271_dub" && c.startFrame === "86400",
    );
    expect(pasted).toMatchObject({
      durationFrames: "72000",
      offsetFrames: "36000",
    });
  });
});

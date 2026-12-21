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
import { readState, dispatchKey, installLanes, pointerDown, pointerUp, selectClipByHeader } from "./AudioEditorEdit.testUtils";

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
  it("shows the yellow snap guide on hover within 8px and clears it past the threshold", () => {
    render(<AudioEditorScreen />);
    const lanes = installLanes();
    fireEvent.pointerMove(lanes, { pointerId: 1, clientX: 5, clientY: 60 });
    expect(lanes).toHaveAttribute("data-snap-frame", "0");
    expect(screen.getByTestId("editor-snap-guide")).toHaveAttribute(
      "data-frame",
      "0",
    );
    fireEvent.pointerMove(lanes, { pointerId: 1, clientX: 50, clientY: 60 });
    expect(lanes).toHaveAttribute("data-snap-frame", "");
  });

  it("trims with one command on release, snaps to a clip edge, and undo restores", () => {
    render(<AudioEditorScreen />);
    const lanes = installLanes();
    selectClipByHeader(lanes, 100);
    pointerDown(lanes, 475, 10);
    fireEvent.pointerMove(lanes, { pointerId: 1, clientX: 460, clientY: 10 });
    // Preview only: EDL unchanged, snap guide at 273600 (track 272 clip end).
    expect(
      readState().clips.find((c) => c.id === "271_dub-1")?.durationFrames,
    ).toBe("288000");
    expect(lanes).toHaveAttribute("data-snap-frame", "273600");
    pointerUp(lanes, 460, 10);
    const trimmed = readState().clips.find((c) => c.id === "271_dub-1");
    expect(trimmed?.durationFrames).toBe("273600");
    expect(lanes).toHaveAttribute("data-snap-frame", "");

    dispatchKey("z", { ctrlKey: true });
    expect(
      readState().clips.find((c) => c.id === "271_dub-1")?.durationFrames,
    ).toBe("288000");
  });

  it("stretches with the lower clock handle, warns outside 0.5x-2x, undo restores", () => {
    render(<AudioEditorScreen />);
    const lanes = installLanes();
    selectClipByHeader(lanes, 100);
    pointerDown(lanes, 470, 85);
    fireEvent.pointerMove(lanes, { pointerId: 1, clientX: 200, clientY: 85 });
    expect(
      readState().clips.find((c) => c.id === "271_dub-1")?.stretch ?? 1,
    ).toBe(1);
    pointerUp(lanes, 200, 85);
    const clip = readState().clips.find((c) => c.id === "271_dub-1");
    expect(clip?.durationFrames).toBe("120000");
    expect(clip?.stretch).toBeCloseTo(120000 / 288000, 5);
    expect(clip?.pitchSemitones ?? 0).toBe(0);
    expect(toastMock.showInfoToast).toHaveBeenCalledWith(
      expect.stringMatching(/0\.5×–2×|quality/i),
    );
    dispatchKey("z", { ctrlKey: true });
    const restored = readState().clips.find((c) => c.id === "271_dub-1");
    expect(restored?.durationFrames).toBe("288000");
    expect(restored?.stretch ?? 1).toBe(1);
  });

  it("moves clips vertically by header drag, eats overlapped clips, and creates a track below", () => {
    render(<AudioEditorScreen />);
    const lanes = installLanes();
    selectClipByHeader(lanes, 100);
    pointerDown(lanes, 100, 12);
    fireEvent.pointerMove(lanes, { pointerId: 1, clientX: 100, clientY: 150 });
    // Preview only.
    expect(readState().clips.find((c) => c.id === "271_dub-1")?.trackId).toBe(
      "271_dub",
    );
    pointerUp(lanes, 100, 150);
    const moved = readState().clips.find((c) => c.id === "271_dub-1");
    expect(moved?.trackId).toBe("272_dub");
    // Underlying 272_dub-1 is completely covered and removed.
    expect(readState().clips.some((c) => c.id === "272_dub-1")).toBe(false);
    dispatchKey("z", { ctrlKey: true });
    expect(readState().clips.some((c) => c.id === "272_dub-1")).toBe(true);
    expect(readState().clips.find((c) => c.id === "271_dub-1")?.trackId).toBe(
      "271_dub",
    );

    // Dragging into empty space below all tracks creates a new track.
    pointerDown(lanes, 100, 12);
    fireEvent.pointerMove(lanes, { pointerId: 1, clientX: 100, clientY: 300 });
    pointerUp(lanes, 100, 300);
    const created = readState();
    expect(created.tracks).toHaveLength(4);
    expect(created.tracks[3]?.name).toBe("Track 4");
    expect(created.clips.find((c) => c.id === "271_dub-1")?.trackId).toBe(
      created.tracks[3]?.id,
    );
  });

  it("changes clip pitch ±1 semitone with Alt+Arrow and renames via F2", () => {
    render(<AudioEditorScreen />);
    const lanes = installLanes();
    selectClipByHeader(lanes, 100);
    dispatchKey("ArrowUp", { altKey: true });
    expect(
      readState().clips.find((c) => c.id === "271_dub-1")?.pitchSemitones,
    ).toBe(1);
    dispatchKey("ArrowDown", { altKey: true });
    dispatchKey("ArrowDown", { altKey: true });
    expect(
      readState().clips.find((c) => c.id === "271_dub-1")?.pitchSemitones,
    ).toBe(-1);
    dispatchKey("z", { ctrlKey: true });
    expect(
      readState().clips.find((c) => c.id === "271_dub-1")?.pitchSemitones,
    ).toBe(0);

    dispatchKey("F2");
    const input = screen.getByRole("textbox", { name: "Rename clip" });
    expect(input).toHaveValue("271_dub");
    fireEvent.change(input, { target: { value: "Intro" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.queryByRole("textbox", { name: "Rename clip" })).toBeNull();
    expect(readState().clips.find((c) => c.id === "271_dub-1")?.name).toBe(
      "Intro",
    );
    dispatchKey("z", { ctrlKey: true });
    expect(readState().clips.find((c) => c.id === "271_dub-1")?.name).toBe(
      "271_dub",
    );

    // Escape cancels rename without changing the name.
    dispatchKey("F2");
    const input2 = screen.getByRole("textbox", { name: "Rename clip" });
    fireEvent.change(input2, { target: { value: "Nope" } });
    fireEvent.keyDown(input2, { key: "Escape" });
    expect(readState().clips.find((c) => c.id === "271_dub-1")?.name).toBe(
      "271_dub",
    );
  });
});

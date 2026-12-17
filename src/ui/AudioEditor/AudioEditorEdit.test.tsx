// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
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

interface ClipState {
  id: string;
  name: string;
  sourceName: string;
  sourceId?: string;
  trackId: string;
  startFrame: string;
  durationFrames: string;
  offsetFrames: string;
  stretch?: number;
  pitchSemitones?: number;
}

interface EdlState {
  sampleRate: number;
  selectedTrackId: string | null;
  selectedClipIds: string[];
  tracks: Array<{ id: string; name: string }>;
  clips: ClipState[];
  selection: {
    startFrame: string;
    endFrame: string;
    trackIds: string[];
  } | null;
}

function readState(): EdlState {
  const raw = screen.getByTestId("editor-edl-state").textContent ?? "{}";
  return JSON.parse(raw) as EdlState;
}

function dispatchKey(key: string, mods: Partial<KeyboardEventInit> = {}): void {
  act(() => {
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, ...mods }),
    );
  });
}

function installLanes(): HTMLElement {
  const lanes = screen.getByTestId("editor-lanes");
  lanes.getBoundingClientRect = () => ({
    left: 0,
    top: 0,
    width: 1200,
    height: 320,
    right: 1200,
    bottom: 320,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  });
  return lanes;
}

function pointerDown(
  lanes: HTMLElement,
  x: number,
  y: number,
  mods: Record<string, unknown> = {},
): void {
  fireEvent.pointerDown(lanes, {
    button: 0,
    pointerId: 1,
    clientX: x,
    clientY: y,
    ...mods,
  });
}

function pointerUp(lanes: HTMLElement, x: number, y: number): void {
  fireEvent.pointerUp(lanes, { pointerId: 1, clientX: x, clientY: y });
}

function click(lanes: HTMLElement, x: number, y: number): void {
  pointerDown(lanes, x, y);
  pointerUp(lanes, x, y);
}

function selectClipByHeader(lanes: HTMLElement, x: number, y = 12): void {
  click(lanes, x, y);
}

function installRuler(width = 990): HTMLElement {
  const ruler = screen.getByTestId("editor-ruler");
  ruler.getBoundingClientRect = () => ({
    left: 0,
    top: 0,
    width,
    height: 28,
    right: width,
    bottom: 28,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  });
  return ruler;
}

function dragTimeRange(
  lanes: HTMLElement,
  fromX: number,
  toX: number,
  y: number,
): void {
  pointerDown(lanes, fromX, y);
  fireEvent.pointerMove(lanes, { pointerId: 1, clientX: toX, clientY: y });
  pointerUp(lanes, toX, y);
}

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

  it("splits at playhead and selection edges, joins adjacent clips, and reports invalid join", () => {
    render(<AudioEditorScreen />);
    const lanes = installLanes();
    // Playhead starts at 1.8s = 86400 frames and splits clips on every track
    // that crosses it (3 sample clips split => 4 + 3 = 7 clips).
    dispatchKey("i", { ctrlKey: true });
    let state = readState();
    expect(state.clips).toHaveLength(7);
    const left = state.clips.find((c) => c.id === "271_dub-1");
    const right = state.clips.find((c) => c.id.startsWith("271_dub-1~"));
    expect(left?.durationFrames).toBe("86400");
    expect(right?.startFrame).toBe("86400");
    expect(right?.durationFrames).toBe("201600");
    expect(right?.offsetFrames).toBe("86400");
    expect(
      BigInt(left?.durationFrames ?? "0") +
        BigInt(right?.durationFrames ?? "0"),
    ).toBe(288000n);
    dispatchKey("z", { ctrlKey: true });
    expect(readState().clips).toHaveLength(4);
    dispatchKey("z", { ctrlKey: true, shiftKey: true });
    expect(readState().clips).toHaveLength(7);

    // Join the two split pieces back on track 271_dub.
    selectClipByHeader(lanes, 50);
    pointerDown(lanes, 200, 12, { ctrlKey: true });
    pointerUp(lanes, 200, 12);
    expect(readState().selectedClipIds).toHaveLength(2);
    dispatchKey("j", { ctrlKey: true });
    state = readState();
    expect(state.clips).toHaveLength(6);
    const merged = state.clips.find((c) => c.id === "271_dub-1");
    expect(merged?.durationFrames).toBe("288000");
    expect(merged?.offsetFrames).toBe("0");

    // Non-adjacent clips: no join, toast explains why.
    selectClipByHeader(lanes, 100);
    pointerDown(lanes, 600, 12, { ctrlKey: true });
    pointerUp(lanes, 600, 12);
    dispatchKey("j", { ctrlKey: true });
    expect(toastMock.showErrorToast).toHaveBeenCalledWith(
      expect.stringMatching(/Cannot join clips/i),
    );
    expect(readState().clips).toHaveLength(6);
  });

  it("splits on click at an integer frame with the S split tool", () => {
    render(<AudioEditorScreen />);
    const lanes = installLanes();
    dispatchKey("s");
    expect(lanes).toHaveAttribute("data-split-tool", "true");
    click(lanes, 180, 60); // 180px -> 108000 frames inside 271_dub-1
    const state = readState();
    expect(state.clips).toHaveLength(5);
    const right = state.clips.find((c) => c.id.startsWith("271_dub-1~"));
    expect(right?.startFrame).toBe("108000");
    expect(right?.offsetFrames).toBe("108000");
    dispatchKey("s");
    expect(lanes).toHaveAttribute("data-split-tool", "false");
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

  it("splits at both selection edges with Ctrl+I and keeps trim-to-selection working", () => {
    render(<AudioEditorScreen />);
    const lanes = installLanes();
    dragTimeRange(lanes, 60, 180, 60);
    dispatchKey("i", { ctrlKey: true });
    let state = readState();
    const track271 = state.clips
      .filter((c) => c.trackId === "271_dub")
      .sort((a, b) =>
        BigInt(a.startFrame) < BigInt(b.startFrame)
          ? -1
          : BigInt(a.startFrame) > BigInt(b.startFrame)
            ? 1
            : 0,
      );
    expect(track271.map((c) => [c.startFrame, c.durationFrames])).toEqual([
      ["0", "36000"],
      ["36000", "72000"],
      ["108000", "180000"],
      ["316800", "163200"],
    ]);

    dispatchKey("z", { ctrlKey: true });
    dragTimeRange(lanes, 60, 180, 60);
    dispatchKey("t", { ctrlKey: true });
    state = readState();
    expect(state.clips).toHaveLength(3);
    expect(state.clips.find((c) => c.trackId === "271_dub")).toMatchObject({
      startFrame: "36000",
      durationFrames: "72000",
      offsetFrames: "36000",
    });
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

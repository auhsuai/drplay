// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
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
import { readState, dispatchKey, installLanes, pointerDown, pointerUp, click, selectClipByHeader, dragTimeRange } from "./AudioEditorEdit.testUtils";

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
});

// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEdl } from "../../audioEditor/edl";
import { createProjectDocument } from "../../audioEditor/projectStore";
import { dbToMeterPercent, METER_COLORS } from "../../audioEditor/meterScale";

const invokeMock = vi.fn();
const toastMock = vi.hoisted(() => ({
  showErrorToast: vi.fn(),
  showInfoToast: vi.fn(),
  showSuccessToast: vi.fn(),
}));
const tokenMock = vi.hoisted(() => ({
  getValidToken: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args) as Promise<unknown>,
}));
vi.mock("../../utils/simpleToast", () => toastMock);
vi.mock("../../utils/errorLog", () => ({
  captureError: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../utils/tokenRefresh", () => ({
  getValidToken: (...args: unknown[]) =>
    tokenMock.getValidToken(...args) as Promise<string | null>,
}));

import { AudioEditorScreen } from "./AudioEditorScreen";

interface TrackPeakFixture {
  id: string;
  peak: number;
}

let currentEngineState: {
  playing: boolean;
  positionFrame: number;
  underrunCount: number;
  deviceSampleRate: number;
  deviceChannels: number;
  errorCount: number;
  configured: boolean;
  trackPeaks?: TrackPeakFixture[];
};

function makeEngineState(
  positionFrame: number,
  playing: boolean,
  trackPeaks?: TrackPeakFixture[],
) {
  return {
    playing,
    positionFrame,
    underrunCount: 0,
    deviceSampleRate: 48000,
    deviceChannels: 2,
    errorCount: 0,
    configured: true,
    ...(trackPeaks ? { trackPeaks } : {}),
  };
}

const savedEdl = createEdl({
  sampleRate: 48000,
  tracks: [
    {
      id: "t1",
      name: "Track 1",
      volumeDb: 0,
      muted: false,
      solo: false,
    },
    {
      id: "t2",
      name: "Track 2",
      volumeDb: 0,
      muted: false,
      solo: false,
    },
  ],
  clips: [
    {
      id: "clip-t1",
      name: "clip t1",
      sourceName: "clip t1",
      trackId: "t1",
      startFrame: 0n,
      durationFrames: 48000n,
      offsetFrames: 0n,
    },
  ],
});

const savedDocument = JSON.stringify(
  createProjectDocument({
    savedAt: 123456,
    episode: 271,
    edl: savedEdl,
    view: { framesPerPixel: 600, viewStartFrame: 0n },
    playheadFrame: 0n,
    selection: null,
  }),
);

function defaultInvoke(cmd: string, args?: Record<string, unknown>): unknown {
  switch (cmd) {
    case "audio_editor_load_project":
      return Promise.resolve({
        content: savedDocument,
        source: "main",
        recovered: false,
        mainCorrupted: false,
        error: null,
      });
    case "audio_editor_save_project":
      return Promise.resolve(undefined);
    case "audio_editor_sync_source_refs":
      return Promise.resolve({ missing: [] });
    case "audio_editor_engine_configure":
    case "audio_editor_engine_update_tracks":
    case "audio_editor_engine_pause":
      return Promise.resolve(makeEngineState(0, false));
    case "audio_editor_engine_play":
      return Promise.resolve(
        makeEngineState(Number(args?.startFrame ?? 0), true),
      );
    case "audio_editor_engine_seek":
      return Promise.resolve(makeEngineState(Number(args?.frame ?? 0), true));
    case "audio_editor_engine_state":
      return Promise.resolve(currentEngineState);
    default:
      return Promise.resolve(undefined);
  }
}

type FrameCallback = (timestamp: number) => void;

interface RafHarness {
  frame: (timestamp: number) => void;
  now: () => number;
  step: (ms: number) => void;
  pending: () => number;
}

function installRaf(startAt = 1000): RafHarness {
  let nextId = 1;
  let current = startAt;
  const callbacks = new Map<number, FrameCallback>();
  vi.stubGlobal(
    "requestAnimationFrame",
    vi.fn((callback: FrameCallback) => {
      const id = nextId;
      nextId += 1;
      callbacks.set(id, callback);
      return id;
    }),
  );
  vi.stubGlobal(
    "cancelAnimationFrame",
    vi.fn((id: number) => {
      callbacks.delete(id);
    }),
  );
  const frame = (timestamp: number): void => {
    const batch = [...callbacks.entries()];
    callbacks.clear();
    act(() => {
      for (const [, callback] of batch) callback(timestamp);
    });
  };
  return {
    frame,
    now: () => current,
    step: (ms: number) => {
      current += ms;
      frame(current);
    },
    pending: () => callbacks.size,
  };
}

function stateCallCount(): number {
  return invokeMock.mock.calls.filter(
    ([cmd]) => cmd === "audio_editor_engine_state",
  ).length;
}

function meterEl(trackId: string): HTMLElement {
  return screen.getByTestId(`editor-meter-${trackId}`);
}

function fillEl(trackId: string): HTMLElement {
  return screen.getByTestId(`editor-meter-fill-${trackId}`);
}

function peakEl(trackId: string): HTMLElement {
  return screen.getByTestId(`editor-meter-peak-${trackId}`);
}

function fillHeight(trackId: string): number {
  return parseFloat(fillEl(trackId).style.height);
}

function levelDb(trackId: string): number {
  return parseFloat(meterEl(trackId).getAttribute("data-level-db") ?? "-60");
}

function peakDb(trackId: string): number {
  return parseFloat(peakEl(trackId).getAttribute("data-peak-db") ?? "-60");
}

async function waitForEnginePollAfter(previousCalls: number): Promise<void> {
  await waitFor(
    () => {
      expect(stateCallCount()).toBeGreaterThan(previousCalls);
    },
    { timeout: 3000 },
  );
  // Flush the poll continuation + React commit/effects for the new levels.
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

let raf: RafHarness;

beforeEach(() => {
  localStorage.clear();
  invokeMock.mockReset();
  invokeMock.mockImplementation((cmd: string, args?: Record<string, unknown>) =>
    defaultInvoke(cmd, args),
  );
  currentEngineState = makeEngineState(0, false);
  raf = installRaf();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function renderReady(): Promise<HTMLElement> {
  render(<AudioEditorScreen token="test-token" />);
  await waitFor(() => {
    expect(screen.getByTestId("editor-meter-t1")).toBeInTheDocument();
    expect(
      invokeMock.mock.calls.some(
        ([cmd]) => cmd === "audio_editor_engine_update_tracks",
      ),
    ).toBe(true);
  });
  return screen.getByTestId("editor-workspace");
}

describe("AudioEditorScreen track meters", () => {
  it("attacks instantly on a transient peak, releases 20 dB/1.7 s, and holds the red peak ~2 s", async () => {
    const workspace = await renderReady();
    expect(fillHeight("t1")).toBe(0);
    expect(fillHeight("t2")).toBe(0);

    currentEngineState = makeEngineState(0, true, [
      { id: "t1", peak: 1 },
      { id: "t2", peak: 0 },
    ]);
    const beforePlay = stateCallCount();
    fireEvent.keyDown(window, { key: " " });
    await waitFor(() => {
      expect(workspace).toHaveAttribute("data-playing", "true");
    });
    await waitForEnginePollAfter(beforePlay);

    // First frame with the transient peak: instant attack to full scale.
    raf.step(100);
    expect(fillHeight("t1")).toBeCloseTo(100, 2);
    expect(fillEl("t1")).toHaveStyle({ backgroundColor: METER_COLORS.fillRed });
    expect(peakEl("t1").style.bottom).toBe("100%");
    expect(peakEl("t1").parentElement?.style.height).toBe("calc(100% - 2px)");
    expect(parseFloat(peakEl("t1").style.height)).toBe(2);
    expect(peakEl("t1")).toHaveStyle({
      backgroundColor: METER_COLORS.peakRed,
    });
    expect(levelDb("t1")).toBe(0);
    expect(peakDb("t1")).toBe(0);
    expect(fillHeight("t2")).toBe(0);
    expect(peakEl("t2").style.opacity).toBe("0");

    // Transient is gone: the next poll reports zero peaks.
    currentEngineState = makeEngineState(0, true, [
      { id: "t1", peak: 0 },
      { id: "t2", peak: 0 },
    ]);
    const callsAfterPeak = stateCallCount();
    await waitForEnginePollAfter(callsAfterPeak);

    // First decaying frame: -1.176 dB after 100 ms, hold still active.
    raf.step(100);
    expect(levelDb("t1")).toBeCloseTo(-1.1765, 2);
    expect(peakDb("t1")).toBe(0);
    expect(peakEl("t1")).toHaveStyle({
      backgroundColor: METER_COLORS.peakRed,
    });

    // 16 more 100 ms frames = 1.7 s total: level -20 dBFS, peak still held.
    for (let i = 0; i < 16; i += 1) {
      raf.step(100);
    }
    expect(levelDb("t1")).toBeCloseTo(-20, 1);
    expect(fillHeight("t1")).toBeCloseTo(dbToMeterPercent(-20), 2);
    expect(fillEl("t1")).toHaveStyle({ backgroundColor: METER_COLORS.fill });
    expect(peakDb("t1")).toBe(0);
    expect(peakEl("t1").style.bottom).toBe("100%");
    expect(peakEl("t1")).toHaveStyle({
      backgroundColor: METER_COLORS.peakRed,
    });

    // 2.0 s: hold ends (3 frames = 300 ms more) and peak stays flat at 2.0 s.
    for (let i = 0; i < 3; i += 1) {
      raf.step(100);
    }
    expect(peakDb("t1")).toBe(0);

    // 2.3 s: 300 ms of peak decay -> ~-3.53 dBFS, red marker turns off.
    for (let i = 0; i < 3; i += 1) {
      raf.step(100);
    }
    expect(peakDb("t1")).toBeCloseTo(-3.529, 1);
    expect(peakEl("t1")).toHaveStyle({
      backgroundColor: METER_COLORS.peak,
    });
    expect(parseFloat(peakEl("t1").style.bottom)).toBeCloseTo(
      dbToMeterPercent(peakDb("t1")),
      2,
    );

    // Everything settles at the floor.
    for (let i = 0; i < 90; i += 1) {
      raf.step(100);
    }
    expect(fillHeight("t1")).toBe(0);
    expect(peakEl("t1").style.bottom).toBe("0%");
    expect(peakEl("t1").style.opacity).toBe("0");
    expect(levelDb("t2")).toBe(-60);
  });

  it("decays in a controlled way on pause instead of snapping to the floor", async () => {
    const workspace = await renderReady();
    currentEngineState = makeEngineState(0, true, [
      { id: "t1", peak: 0.5 },
      { id: "t2", peak: 1 },
    ]);
    const beforePlay = stateCallCount();
    fireEvent.keyDown(window, { key: " " });
    await waitFor(() => {
      expect(workspace).toHaveAttribute("data-playing", "true");
    });
    await waitForEnginePollAfter(beforePlay);
    raf.step(100);
    expect(levelDb("t1")).toBeCloseTo(-6.0206, 2);
    expect(levelDb("t2")).toBe(0);

    // Pause via Space: raw drops to silence, but the meter must release.
    fireEvent.keyDown(window, { key: " " });
    await waitFor(() => {
      expect(workspace).toHaveAttribute("data-playing", "false");
    });
    await act(async () => {
      await Promise.resolve();
    });
    raf.step(100);
    expect(levelDb("t1")).toBeLessThan(-6.0206);
    expect(levelDb("t1")).toBeGreaterThan(-7.5);
    expect(fillHeight("t1")).toBeGreaterThan(0);
    expect(peakDb("t1")).toBeCloseTo(-6.0206, 2);

    for (let i = 0; i < 16; i += 1) {
      raf.step(100);
    }
    expect(levelDb("t1")).toBeCloseTo(-26.02, 1);
    expect(peakDb("t1")).toBeCloseTo(-6.0206, 2);
    expect(fillHeight("t1")).toBeGreaterThan(0);

    for (let i = 0; i < 90; i += 1) {
      raf.step(100);
    }
    expect(fillHeight("t1")).toBe(0);
    expect(fillHeight("t2")).toBe(0);
    expect(peakEl("t2").style.opacity).toBe("0");
  });

  it("shows post-gain mute/solo/volume levels without inventing a muted track level", async () => {
    const workspace = await renderReady();
    // Engine already applies mute/solo/volume to peaks: t1 muted -> 0,
    // t2 soloed at -12 dBFS.
    currentEngineState = makeEngineState(0, true, [
      { id: "t1", peak: 0 },
      { id: "t2", peak: 0.251 },
    ]);
    const beforePlay = stateCallCount();
    fireEvent.keyDown(window, { key: " " });
    await waitFor(() => {
      expect(workspace).toHaveAttribute("data-playing", "true");
    });
    await waitForEnginePollAfter(beforePlay);
    raf.step(100);
    expect(fillHeight("t2")).toBeCloseTo(dbToMeterPercent(-12), 1);
    expect(levelDb("t2")).toBeCloseTo(-12, 1);
    expect(fillEl("t2")).toHaveStyle({ backgroundColor: METER_COLORS.fill });
    expect(levelDb("t1")).toBe(-60);
    expect(fillHeight("t1")).toBe(0);
    expect(peakDb("t1")).toBe(-60);
    expect(peakEl("t1").style.opacity).toBe("0");

    // Soloed track gets full scale while the muted track stays at the floor.
    currentEngineState = makeEngineState(0, true, [
      { id: "t1", peak: 0 },
      { id: "t2", peak: 1 },
    ]);
    const callsAfterMuted = stateCallCount();
    await waitForEnginePollAfter(callsAfterMuted);
    raf.step(100);
    expect(levelDb("t2")).toBeCloseTo(0, 1);
    expect(fillHeight("t2")).toBeCloseTo(100, 2);
    expect(fillEl("t2")).toHaveStyle({ backgroundColor: METER_COLORS.fillRed });
    expect(peakEl("t2")).toHaveStyle({
      backgroundColor: METER_COLORS.peakRed,
    });
    expect(levelDb("t1")).toBe(-60);
    expect(fillHeight("t1")).toBe(0);
  });

  it("renders every track with its own meter and dBFS marks even without engine levels", async () => {
    await renderReady();
    expect(screen.getByTestId("editor-meter-t2")).toBeInTheDocument();
    expect(screen.getByTestId("editor-meter-mark-t1-0")).toHaveTextContent("0");
    expect(screen.getByTestId("editor-meter-mark-t1--24")).toHaveTextContent(
      "-24",
    );
    expect(fillHeight("t1")).toBe(0);
    expect(fillHeight("t2")).toBe(0);
  });
});

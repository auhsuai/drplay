// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEdl } from "../../audioEditor/edl";
import { createProjectDocument } from "../../audioEditor/projectStore";
import { dbToMeterPercent } from "../../audioEditor/meterScale";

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

function fillHeight(trackId: string): number {
  const el = screen.getByTestId(`editor-meter-fill-${trackId}`);
  return parseFloat(el.style.height);
}

beforeEach(() => {
  localStorage.clear();
  invokeMock.mockReset();
  invokeMock.mockImplementation((cmd: string, args?: Record<string, unknown>) =>
    defaultInvoke(cmd, args),
  );
  currentEngineState = makeEngineState(0, false);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("AudioEditorScreen track meters", () => {
  it("maps engine track peaks to each track meter while playing and drops on pause/stop", async () => {
    render(<AudioEditorScreen token="test-token" />);
    await waitFor(() => {
      expect(screen.getByTestId("editor-meter-t1")).toBeInTheDocument();
      expect(
        invokeMock.mock.calls.some(
          ([cmd]) => cmd === "audio_editor_engine_update_tracks",
        ),
      ).toBe(true);
    });
    const workspace = screen.getByTestId("editor-workspace");
    expect(fillHeight("t1")).toBe(0);
    expect(fillHeight("t2")).toBe(0);

    currentEngineState = makeEngineState(0, true, [
      { id: "t1", peak: 0.5 },
      { id: "t2", peak: 1 },
    ]);
    fireEvent.keyDown(window, { key: " " });
    await waitFor(() => {
      expect(workspace).toHaveAttribute("data-playing", "true");
    });
    await waitFor(() => {
      expect(fillHeight("t1")).toBeGreaterThan(0);
    });
    expect(fillHeight("t1")).toBeCloseTo(dbToMeterPercent(-6.0206), 2);
    expect(fillHeight("t2")).toBeCloseTo(100, 3);

    // Pause via Space: meter drops to the bottom immediately.
    fireEvent.keyDown(window, { key: " " });
    await waitFor(() => {
      expect(workspace).toHaveAttribute("data-playing", "false");
    });
    expect(fillHeight("t1")).toBe(0);
    expect(fillHeight("t2")).toBe(0);

    // Play again, then engine reports stopped (end of timeline) -> bottom.
    currentEngineState = makeEngineState(0, true, [
      { id: "t1", peak: 0.25 },
      { id: "t2", peak: 0.001 },
    ]);
    fireEvent.keyDown(window, { key: " " });
    await waitFor(() => {
      expect(workspace).toHaveAttribute("data-playing", "true");
    });
    await waitFor(() => {
      expect(fillHeight("t1")).toBeCloseTo(dbToMeterPercent(-12.0412), 2);
    });
    expect(fillHeight("t2")).toBe(0);

    currentEngineState = makeEngineState(192000, false, [
      { id: "t1", peak: 0.25 },
      { id: "t2", peak: 1 },
    ]);
    await waitFor(
      () => {
        expect(workspace).toHaveAttribute("data-playing", "false");
      },
      { timeout: 2000 },
    );
    expect(fillHeight("t1")).toBe(0);
    expect(fillHeight("t2")).toBe(0);
  });

  it("renders every track with its own meter and dBFS marks even without engine levels", async () => {
    render(<AudioEditorScreen token="test-token" />);
    await waitFor(() => {
      expect(screen.getByTestId("editor-meter-t1")).toBeInTheDocument();
    });
    expect(screen.getByTestId("editor-meter-t2")).toBeInTheDocument();
    expect(screen.getByTestId("editor-meter-mark-t1-0")).toHaveTextContent("0");
    expect(screen.getByTestId("editor-meter-mark-t1--24")).toHaveTextContent(
      "-24",
    );
    expect(fillHeight("t1")).toBe(0);
    expect(fillHeight("t2")).toBe(0);
  });
});

// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Edl } from "../../audioEditor/edl";
import { encodePeaks, buildPeaks } from "../../audioEditor/peaks";
import {
  loadDashboardSettings,
  saveDashboardSettings,
} from "../../audioEditor/settings";
import { createProjectDocument } from "../../audioEditor/projectStore";
import { TRACK_COLOR_PALETTE } from "../../audioEditor/trackColors";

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

interface FormatState {
  format: string;
  channels: number;
  sampleRate: number;
  bitDepth: number | null;
  durationFrames: string;
}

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
  formantCompensation?: boolean;
  sourceFormat?: FormatState;
}

interface EdlState {
  sampleRate: number;
  selectedTrackId: string | null;
  selectedClipIds: string[];
  tracks: Array<{
    id: string;
    name: string;
    volumeDb: number;
    muted: boolean;
    solo: boolean;
    color: string;
    format?: FormatState | null;
  }>;
  clips: ClipState[];
}

function readState(): EdlState {
  const raw = screen.getByTestId("editor-edl-state").textContent ?? "{}";
  return JSON.parse(raw) as EdlState;
}

function clipById(id: string): ClipState {
  const clip = readState().clips.find((item) => item.id === id);
  if (!clip) throw new Error(`clip ${id} not found`);
  return clip;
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

function clickLanes(lanes: HTMLElement, x: number, y: number): void {
  fireEvent.pointerDown(lanes, {
    button: 0,
    pointerId: 1,
    clientX: x,
    clientY: y,
  });
  fireEvent.pointerUp(lanes, { pointerId: 1, clientX: x, clientY: y });
}

function selectFirstClip(lanes: HTMLElement): void {
  clickLanes(lanes, 100, 12);
}

function base64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

function peaksResponse(
  levelFrames: number,
  startFrame: number,
  endFrame: number,
) {
  const alignedStart = Math.floor(startFrame / levelFrames) * levelFrames;
  const alignedEnd =
    Math.ceil(Math.max(endFrame, alignedStart + levelFrames) / levelFrames) *
    levelFrames;
  const bucketCount = Math.max(1, (alignedEnd - alignedStart) / levelFrames);
  const empty = buildPeaks(new Float32Array(levelFrames), levelFrames, 48000);
  const base = empty.channels[0]?.[0] ?? { min: 0, max: 0, rms: 0 };
  const channel = Array.from({ length: bucketCount }, () => ({ ...base }));
  return {
    sampleRate: 48000,
    levelFrames,
    startFrame: alignedStart,
    dataBase64: base64(
      encodePeaks({
        sampleRate: 48000,
        framesPerBucket: levelFrames,
        bucketCount,
        channels: [channel],
      }),
    ),
    ready: Array.from({ length: bucketCount }, () => true),
  };
}

function engineState(positionFrame: number, playing: boolean) {
  return {
    playing,
    positionFrame,
    underrunCount: 0,
    deviceSampleRate: 48000,
    deviceChannels: 2,
    errorCount: 0,
    configured: true,
  };
}

interface SourceFixture {
  sourceId: string;
  format: string;
  channels: number;
  sampleRate: number;
  bitDepth: number | null;
  durationFrames: number;
  sizeBytes: number;
  md5: string;
}

let sourceFixtures: Record<string, SourceFixture> = {};
let loadProjectResponse: unknown = {
  content: null,
  source: "none",
  recovered: false,
  mainCorrupted: false,
  error: null,
};

function defaultInvoke(cmd: string, args?: Record<string, unknown>): unknown {
  switch (cmd) {
    case "audio_editor_load_project":
      return Promise.resolve(loadProjectResponse);
    case "audio_editor_save_project":
      return Promise.resolve(undefined);
    case "audio_editor_prepare_source": {
      const meta = args?.meta as { fileId: string };
      return Promise.resolve({
        fileId: meta.fileId,
        path: `C:/tmp/${meta.fileId}`,
        chunkSize: 6 * 1024 * 1024,
        chunkCount: 1,
        doneChunks: [0],
        complete: true,
      });
    }
    case "audio_editor_download_chunk":
      return Promise.resolve({
        chunkIndex: args?.chunkIndex ?? 0,
        doneChunks: [args?.chunkIndex ?? 0],
        complete: true,
      });
    case "audio_editor_open_source": {
      const sourceId = args?.sourceId as string;
      const info = sourceFixtures[sourceId];
      if (!info) return Promise.reject(new Error("unknown source"));
      return Promise.resolve({ ...info, seekAnchors: 2, peaksCached: false });
    }
    case "audio_editor_sync_source_refs":
      return Promise.resolve({ missing: [] });
    case "audio_editor_engine_device_info":
      return Promise.resolve({ sampleRate: 48000, channels: 2 });
    case "audio_editor_engine_configure":
    case "audio_editor_engine_update_tracks":
    case "audio_editor_engine_pause":
      return Promise.resolve(engineState(0, false));
    case "audio_editor_engine_play":
      return Promise.resolve(engineState(Number(args?.startFrame ?? 0), true));
    case "audio_editor_engine_seek":
      return Promise.resolve(engineState(Number(args?.frame ?? 0), false));
    case "audio_editor_engine_state":
      return Promise.resolve(engineState(0, false));
    case "audio_editor_decode_chunk":
      return Promise.resolve(true);
    case "audio_editor_peaks_range":
      return Promise.resolve(
        peaksResponse(
          Number(args?.levelFrames ?? 256),
          Number(args?.startFrame ?? 0),
          Number(args?.endFrame ?? 0),
        ),
      );
    case "audio_editor_build_peaks_step":
      return Promise.resolve({
        readyBuckets: 1,
        totalBuckets: 1,
        fullyReady: true,
      });
    case "audio_editor_chunk_for_frame":
      return Promise.resolve(0);
    case "audio_editor_set_view_pins":
    case "audio_editor_release_owner":
    case "audio_editor_release_source":
    case "audio_editor_dispose":
      return Promise.resolve(undefined);
    default:
      return Promise.reject(new Error(`unexpected command ${cmd}`));
  }
}

beforeEach(() => {
  localStorage.clear();
  invokeMock.mockReset();
  invokeMock.mockImplementation((cmd: string, args?: Record<string, unknown>) =>
    defaultInvoke(cmd, args),
  );
  toastMock.showErrorToast.mockReset();
  toastMock.showInfoToast.mockReset();
  toastMock.showSuccessToast.mockReset();
  tokenMock.getValidToken.mockReset();
  tokenMock.getValidToken.mockResolvedValue("test-token");
  sourceFixtures = {};
  loadProjectResponse = {
    content: null,
    source: "none",
    recovered: false,
    mainCorrupted: false,
    error: null,
  };
  HTMLElement.prototype.setPointerCapture = vi.fn();
  HTMLElement.prototype.releasePointerCapture = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Pitch and Speed dialog", () => {
  it("requires a selected clip and never starts playback", () => {
    render(<AudioEditorScreen />);
    installLanes();
    dispatchKey("P", { ctrlKey: true, shiftKey: true });
    expect(
      screen.queryByRole("dialog", { name: "Pitch and speed" }),
    ).toBeNull();
    expect(toastMock.showErrorToast).toHaveBeenCalledWith(
      "Select a clip first",
    );
    expect(
      invokeMock.mock.calls.some(([cmd]) => cmd === "audio_editor_engine_play"),
    ).toBe(false);
  });

  it("applies semitones, cents, speed and Optimize for voice as one undoable edit", () => {
    render(<AudioEditorScreen />);
    const lanes = installLanes();
    selectFirstClip(lanes);
    dispatchKey("P", { ctrlKey: true, shiftKey: true });
    const dialog = screen.getByRole("dialog", { name: "Pitch and speed" });
    expect(within(dialog).getByLabelText("Semitones")).toHaveValue(0);
    expect(within(dialog).getByLabelText("Cents")).toHaveValue(0);
    expect(within(dialog).getByLabelText("Speed %")).toHaveValue(100);

    fireEvent.change(within(dialog).getByLabelText("Semitones"), {
      target: { value: "2" },
    });
    fireEvent.change(within(dialog).getByLabelText("Cents"), {
      target: { value: "50" },
    });
    fireEvent.change(within(dialog).getByLabelText("Speed %"), {
      target: { value: "200" },
    });
    fireEvent.click(within(dialog).getByLabelText("Optimize for voice"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Done" }));

    expect(
      screen.queryByRole("dialog", { name: "Pitch and speed" }),
    ).toBeNull();
    expect(clipById("271_dub-1")).toMatchObject({
      pitchSemitones: 2.5,
      stretch: 0.5,
      durationFrames: "144000",
      formantCompensation: true,
    });
    dispatchKey("z", { ctrlKey: true });
    expect(clipById("271_dub-1").stretch ?? 1).toBe(1);
    expect(clipById("271_dub-1").durationFrames).toBe("288000");
    expect(clipById("271_dub-1").pitchSemitones ?? 0).toBe(0);
    expect(clipById("271_dub-1").formantCompensation ?? false).toBe(false);

    // Out-of-range speed warns (does not block).
    dispatchKey("P", { ctrlKey: true, shiftKey: true });
    const dialog2 = screen.getByRole("dialog", { name: "Pitch and speed" });
    fireEvent.change(within(dialog2).getByLabelText("Speed %"), {
      target: { value: "300" },
    });
    fireEvent.keyDown(within(dialog2).getByLabelText("Speed %"), {
      key: "Enter",
    });
    expect(toastMock.showInfoToast).toHaveBeenCalledWith(
      expect.stringMatching(/quality/i),
    );
    expect(clipById("271_dub-1").stretch).toBeCloseTo(1 / 3, 5);

    // Invalid speed is rejected with an inline error.
    dispatchKey("P", { ctrlKey: true, shiftKey: true });
    const dialog3 = screen.getByRole("dialog", { name: "Pitch and speed" });
    fireEvent.change(within(dialog3).getByLabelText("Speed %"), {
      target: { value: "2000" },
    });
    fireEvent.click(within(dialog3).getByRole("button", { name: "Done" }));
    expect(within(dialog3).getByRole("alert")).toHaveTextContent(/1–1000/);
    expect(
      screen.getByRole("dialog", { name: "Pitch and speed" }),
    ).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(
      screen.queryByRole("dialog", { name: "Pitch and speed" }),
    ).toBeNull();
  });
});

describe("Stretch badge exact percent input", () => {
  it("opens on badge click; Enter/blur apply and Esc cancels", () => {
    render(<AudioEditorScreen />);
    const lanes = installLanes();
    selectFirstClip(lanes);
    dispatchKey("P", { ctrlKey: true, shiftKey: true });
    const dialog = screen.getByRole("dialog", { name: "Pitch and speed" });
    fireEvent.change(within(dialog).getByLabelText("Speed %"), {
      target: { value: "200" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Done" }));
    expect(clipById("271_dub-1").stretch).toBe(0.5);

    clickLanes(lanes, 220, 15);
    const input = screen.getByRole("spinbutton", { name: "Stretch percent" });
    expect(input).toHaveValue(200);
    fireEvent.change(input, { target: { value: "150" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(
      screen.queryByRole("spinbutton", { name: "Stretch percent" }),
    ).toBeNull();
    expect(clipById("271_dub-1").stretch).toBeCloseTo(100 / 150, 5);
    expect(clipById("271_dub-1").durationFrames).toBe("192000");

    dispatchKey("z", { ctrlKey: true });
    expect(clipById("271_dub-1").stretch).toBe(0.5);

    // Esc cancels without changing the EDL.
    clickLanes(lanes, 220, 15);
    const input2 = screen.getByRole("spinbutton", { name: "Stretch percent" });
    fireEvent.change(input2, { target: { value: "125" } });
    fireEvent.keyDown(input2, { key: "Escape" });
    expect(clipById("271_dub-1").stretch).toBe(0.5);

    // Blur commits a valid value.
    clickLanes(lanes, 220, 15);
    const input3 = screen.getByRole("spinbutton", { name: "Stretch percent" });
    fireEvent.change(input3, { target: { value: "160" } });
    fireEvent.blur(input3);
    expect(clipById("271_dub-1").stretch).toBeCloseTo(100 / 160, 5);
    expect(clipById("271_dub-1").durationFrames).toBe("180000");
  });
});

describe("track more menu", () => {
  it("lists only the phase 6 track menu items", async () => {
    render(<AudioEditorScreen />);
    fireEvent.click(
      screen.getByRole("button", { name: "More actions 271_dub" }),
    );
    const menu = await screen.findByRole("menu", {
      name: "Track actions 271_dub",
    });
    const labels = within(menu)
      .getAllByRole("menuitem")
      .map((item) => item.textContent?.trim());
    expect(labels).toEqual([
      "Rename",
      "Duplicate",
      "Delete",
      "Format",
      "Rate",
      "Resample track...",
      "Apply setup",
    ]);
    for (const forbidden of [
      "Move track",
      "Track visualization",
      "Track color",
      "Show vertical rulers",
      "Meters & monitoring",
      "Make stereo track",
    ]) {
      expect(screen.queryByText(forbidden)).toBeNull();
    }
  });

  it("renames, duplicates and deletes tracks undoably", async () => {
    render(<AudioEditorScreen />);
    const openMenu = async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "More actions 271_dub" }),
      );
      return screen.findByRole("menu", { name: "Track actions 271_dub" });
    };

    let menu = await openMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Rename" }));
    const renameInput = screen.getByRole("textbox", { name: "Rename track" });
    expect(renameInput).toHaveValue("271_dub");
    fireEvent.change(renameInput, { target: { value: "Voice" } });
    fireEvent.keyDown(renameInput, { key: "Enter" });
    expect(screen.getByText("Voice", { selector: "span" })).toBeInTheDocument();
    dispatchKey("z", { ctrlKey: true });
    expect(
      screen.getByText("271_dub", { selector: "span" }),
    ).toBeInTheDocument();

    menu = await openMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Duplicate" }));
    let state = readState();
    expect(state.tracks).toHaveLength(4);
    expect(state.tracks[1]?.name).toBe("271_dub copy");
    expect(state.clips).toHaveLength(6);
    expect(
      state.clips.filter((c) => c.trackId === state.tracks[1]?.id),
    ).toHaveLength(2);
    dispatchKey("z", { ctrlKey: true });
    expect(readState().tracks).toHaveLength(3);

    menu = await openMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Delete" }));
    state = readState();
    expect(state.tracks.map((t) => t.id)).toEqual(["272_dub", "273_dub"]);
    expect(state.clips).toHaveLength(2);
    expect(state.selectedTrackId).toBe("272_dub");
    dispatchKey("z", { ctrlKey: true });
    state = readState();
    expect(state.tracks).toHaveLength(3);
    expect(state.clips).toHaveLength(4);
  });

  it("changes Format and Rate, resamples via dialog, and applies dashboard setup undoably", async () => {
    saveDashboardSettings({
      ...loadDashboardSettings(),
      format: "flac",
      channels: "mono",
      sampleRate: 44100,
      bitDepth: 24,
      customChannelCount: 2,
    });
    render(<AudioEditorScreen />);
    const openMenu = async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "More actions 271_dub" }),
      );
      return screen.findByRole("menu", { name: "Track actions 271_dub" });
    };

    let menu = await openMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Format" }));
    const formatMenu = screen.getByRole("menu", { name: "Format" });
    expect(
      within(formatMenu).getByRole("menuitemcheckbox", { name: "16-bit PCM" }),
    ).toBeInTheDocument();
    expect(
      within(formatMenu).getByRole("menuitemcheckbox", { name: "24-bit PCM" }),
    ).toBeInTheDocument();
    fireEvent.click(
      within(formatMenu).getByRole("menuitemcheckbox", {
        name: "32-bit Float",
      }),
    );
    let track = readState().tracks.find((t) => t.id === "271_dub");
    expect(track?.format).toMatchObject({
      format: "wav",
      bitDepth: 32,
      sampleRate: 48000,
    });
    dispatchKey("z", { ctrlKey: true });
    expect(
      readState().tracks.find((t) => t.id === "271_dub")?.format,
    ).toBeNull();

    menu = await openMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Rate" }));
    const rateMenu = screen.getByRole("menu", { name: "Rate" });
    fireEvent.click(
      within(rateMenu).getByRole("menuitemcheckbox", { name: "44100 Hz" }),
    );
    track = readState().tracks.find((t) => t.id === "271_dub");
    expect(track?.format).toMatchObject({
      format: "wav",
      sampleRate: 44100,
      bitDepth: 24,
    });
    expect(track?.format?.durationFrames).toBe("441000");
    expect(clipById("271_dub-1").durationFrames).toBe("288000");
    dispatchKey("z", { ctrlKey: true });

    const before = clipById("271_dub-1");
    menu = await openMenu();
    fireEvent.click(
      within(menu).getByRole("menuitem", { name: "Resample track..." }),
    );
    const resampleDialog = screen.getByRole("dialog", {
      name: "Resample track",
    });
    const select = within(resampleDialog).getByLabelText("Sample rate");
    expect(select).toHaveValue("48000");
    fireEvent.change(select, { target: { value: "22050" } });
    fireEvent.click(
      within(resampleDialog).getByRole("button", { name: "Resample" }),
    );
    track = readState().tracks.find((t) => t.id === "271_dub");
    expect(track?.format?.sampleRate).toBe(22050);
    expect(clipById("271_dub-1")).toMatchObject({
      startFrame: before.startFrame,
      durationFrames: before.durationFrames,
    });
    expect(clipById("271_dub-1").stretch ?? 1).toBe(before.stretch ?? 1);
    expect(clipById("271_dub-1").pitchSemitones ?? 0).toBe(
      before.pitchSemitones ?? 0,
    );
    dispatchKey("z", { ctrlKey: true });

    menu = await openMenu();
    fireEvent.click(
      within(menu).getByRole("menuitem", { name: "Apply setup" }),
    );
    track = readState().tracks.find((t) => t.id === "271_dub");
    expect(track?.format).toMatchObject({
      format: "flac",
      channels: 1,
      sampleRate: 44100,
      bitDepth: 24,
    });
    // Other tracks are untouched.
    expect(
      readState().tracks.find((t) => t.id === "272_dub")?.format,
    ).toBeNull();
    dispatchKey("z", { ctrlKey: true });
    expect(
      readState().tracks.find((t) => t.id === "271_dub")?.format,
    ).toBeNull();
  });
});

describe("project autosave and restore", () => {
  const savedEdl: Edl = {
    sampleRate: 48000,
    selectedTrackId: "source-src-271",
    selectedClipIds: ["clip-src"],
    tracks: [
      {
        id: "source-src-271",
        name: "271",
        volumeDb: -1,
        muted: false,
        solo: false,
        color: TRACK_COLOR_PALETTE[0],
        format: {
          format: "flac",
          channels: 2,
          sampleRate: 48000,
          bitDepth: 24,
          durationFrames: 144000n,
          sizeBytes: 2000,
          md5: "md5-src",
        },
      },
      {
        id: "dub-dub-271",
        name: "271_dub",
        volumeDb: 0,
        muted: true,
        solo: false,
        color: TRACK_COLOR_PALETTE[1],
        format: {
          format: "mp3",
          channels: 1,
          sampleRate: 44100,
          bitDepth: null,
          durationFrames: 176400n,
          sizeBytes: 1000,
          md5: "md5-dub",
        },
      },
    ],
    clips: [
      {
        id: "clip-src",
        name: "271",
        sourceName: "271.flac",
        sourceId: "src-271",
        trackId: "source-src-271",
        color: TRACK_COLOR_PALETTE[0],
        startFrame: 1000n,
        durationFrames: 144000n,
        offsetFrames: 100n,
        stretch: 1.25,
        pitchSemitones: -2.5,
        formantCompensation: true,
        sourceFormat: {
          format: "flac",
          channels: 2,
          sampleRate: 48000,
          bitDepth: 24,
          durationFrames: 144000n,
          sizeBytes: 2000,
          md5: "md5-src",
        },
      },
      {
        id: "clip-dub",
        name: "271_dub",
        sourceName: "271_dub.mp3",
        sourceId: "dub-271",
        trackId: "dub-dub-271",
        color: TRACK_COLOR_PALETTE[1],
        startFrame: 0n,
        durationFrames: 153600n,
        offsetFrames: 0n,
        stretch: 0.8,
        pitchSemitones: 3,
        sourceFormat: {
          format: "mp3",
          channels: 1,
          sampleRate: 44100,
          bitDepth: null,
          durationFrames: 176400n,
          sizeBytes: 1000,
          md5: "md5-dub",
        },
      },
    ],
  };

  function installRestoreFixtures() {
    sourceFixtures = {
      "src-271": {
        sourceId: "src-271",
        format: "flac",
        channels: 2,
        sampleRate: 48000,
        bitDepth: 24,
        durationFrames: 144000,
        sizeBytes: 2000,
        md5: "md5-src",
      },
      "dub-271": {
        sourceId: "dub-271",
        format: "mp3",
        channels: 1,
        sampleRate: 44100,
        bitDepth: null,
        durationFrames: 192000,
        sizeBytes: 1000,
        md5: "md5-dub",
      },
    };
    loadProjectResponse = {
      content: JSON.stringify(
        createProjectDocument({
          savedAt: 123456,
          episode: 271,
          edl: savedEdl,
          view: { framesPerPixel: 300, viewStartFrame: 12000n },
          playheadFrame: 4567n,
          selection: {
            startFrame: 100n,
            endFrame: 200n,
            trackIds: ["source-src-271"],
          },
        }),
      ),
      source: "main",
      recovered: false,
      mainCorrupted: false,
      error: null,
    };
  }

  function stubDriveMetadata(
    pick: (id: string) => { status: number; body: unknown } | "network-error",
  ) {
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      const id = /files\/([^?]+)/.exec(url)?.[1] ?? "";
      const result = pick(decodeURIComponent(id));
      if (result === "network-error") {
        return Promise.reject(new Error("network down"));
      }
      return Promise.resolve(
        new Response(JSON.stringify(result.body), { status: result.status }),
      );
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  function okMetadata(id: string): { status: number; body: unknown } {
    const info = sourceFixtures[id];
    return {
      status: 200,
      body: {
        id,
        name: id === "src-271" ? "271.flac" : "271_dub.mp3",
        size: String(info?.sizeBytes ?? 0),
        md5Checksum: (info?.md5 ?? "").toUpperCase(),
      },
    };
  }

  it("restores the saved project from backup with tracks, clips, stretch, pitch, format, view and playhead", async () => {
    installRestoreFixtures();
    loadProjectResponse = {
      ...(loadProjectResponse as Record<string, unknown>),
      source: "backup",
      recovered: true,
      mainCorrupted: true,
      error: "primary project file was corrupt; loaded backup",
    };
    stubDriveMetadata(okMetadata);

    render(<AudioEditorScreen token="test-token" />);
    await waitFor(() => {
      expect(
        screen.getByTestId("editor-track-source-src-271"),
      ).toBeInTheDocument();
    });
    const state = readState();
    expect(state.tracks.map((t) => t.id)).toEqual([
      "source-src-271",
      "dub-dub-271",
    ]);
    expect(state.tracks.map((t) => t.color)).toEqual([
      TRACK_COLOR_PALETTE[0],
      TRACK_COLOR_PALETTE[1],
    ]);
    expect(state.clips.find((c) => c.id === "clip-src")).toMatchObject({
      stretch: 1.25,
      pitchSemitones: -2.5,
      formantCompensation: true,
      sourceFormat: { format: "flac", sampleRate: 48000 },
    });
    expect(state.clips.find((c) => c.id === "clip-dub")).toMatchObject({
      stretch: 0.8,
      pitchSemitones: 3,
    });
    expect(screen.getByTestId("editor-playhead-frame")).toHaveTextContent(
      "4567",
    );
    expect(screen.getByTestId("editor-workspace")).toHaveAttribute(
      "data-pixels-per-second",
      "160",
    );
    await waitFor(() => {
      expect(toastMock.showInfoToast).toHaveBeenCalledWith(
        "Recovered project from backup",
      );
    });
    expect(toastMock.showSuccessToast).not.toHaveBeenCalled();
    expect(screen.queryByTestId("editor-project-error")).toBeNull();
    const openIds = invokeMock.mock.calls
      .filter(([cmd]) => cmd === "audio_editor_open_source")
      .map(([, args]) => (args as { sourceId: string }).sourceId)
      .sort();
    expect(openIds).toEqual(["dub-271", "src-271"]);
    await waitFor(() => {
      const configureCalls = invokeMock.mock.calls.filter(
        ([cmd]) => cmd === "audio_editor_engine_configure",
      );
      expect(configureCalls.length).toBeGreaterThan(0);
      const config = (
        configureCalls[configureCalls.length - 1]?.[1] as {
          config: {
            clips: Array<Record<string, unknown>>;
            tracks: Array<{ id: string; channels: number }>;
          };
        }
      ).config;
      expect(config.clips.find((c) => c.id === "clip-dub")).toMatchObject({
        stretch: 0.8,
        pitchSemitones: 3,
      });
      expect(config.tracks.find((t) => t.id === "dub-dub-271")?.channels).toBe(
        1,
      );
    });
  });

  it("normalizes a legacy restored project with mute+solo to mute-only in UI and engine config", async () => {
    installRestoreFixtures();
    const legacyDoc = JSON.parse(
      (loadProjectResponse as { content: string }).content,
    ) as {
      edl: {
        tracks: Array<{
          id: string;
          muted: boolean;
          solo: boolean;
          color?: string;
        }>;
      };
    };
    const sourceTrack = legacyDoc.edl.tracks.find(
      (track) => track.id === "source-src-271",
    );
    const dubTrack = legacyDoc.edl.tracks.find(
      (track) => track.id === "dub-dub-271",
    );
    if (!sourceTrack || !dubTrack) throw new Error("missing legacy tracks");
    delete sourceTrack.color;
    delete dubTrack.color;
    dubTrack.muted = true;
    dubTrack.solo = true;
    loadProjectResponse = {
      ...(loadProjectResponse as Record<string, unknown>),
      content: JSON.stringify(legacyDoc),
      source: "backup",
      recovered: true,
      mainCorrupted: true,
      error: "primary project file was corrupt; loaded backup",
    };
    stubDriveMetadata(okMetadata);

    render(<AudioEditorScreen token="test-token" />);
    await waitFor(() => {
      expect(
        screen.getByTestId("editor-track-dub-dub-271"),
      ).toBeInTheDocument();
    });
    expect(
      readState().tracks.find((track) => track.id === "dub-dub-271"),
    ).toMatchObject({ muted: true, solo: false });
    expect(
      readState().tracks.find((track) => track.id === "source-src-271")?.color,
    ).toBe(TRACK_COLOR_PALETTE[0]);
    expect(
      readState().tracks.find((track) => track.id === "dub-dub-271")?.color,
    ).toBe(TRACK_COLOR_PALETTE[1]);
    expect(
      screen.getByRole("button", { name: "Mute 271_dub" }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(
      screen.getByRole("button", { name: "Solo 271_dub" }),
    ).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByTestId("editor-track-dub-dub-271")).toHaveAttribute(
      "data-level",
      "muted",
    );
    await waitFor(() => {
      const configureCalls = invokeMock.mock.calls.filter(
        ([cmd]) => cmd === "audio_editor_engine_configure",
      );
      expect(configureCalls.length).toBeGreaterThan(0);
      const config = (
        configureCalls[configureCalls.length - 1]?.[1] as {
          config: {
            tracks: Array<{ id: string; muted: boolean; solo: boolean }>;
          };
        }
      ).config;
      expect(
        config.tracks.find((track) => track.id === "dub-dub-271"),
      ).toMatchObject({ muted: true, solo: false });
    });
  });

  it("reports changed/deleted Drive sources clearly without using cached copies", async () => {
    installRestoreFixtures();
    stubDriveMetadata((id) => {
      if (id === "src-271") {
        return {
          status: 200,
          body: {
            id,
            name: "271.flac",
            size: "2000",
            md5Checksum: "CHANGED",
          },
        };
      }
      return { status: 404, body: {} };
    });

    render(<AudioEditorScreen token="test-token" />);
    await waitFor(() => {
      expect(
        screen.getByTestId("editor-track-source-src-271"),
      ).toBeInTheDocument();
    });
    await waitFor(() => {
      expect(screen.getByTestId("editor-project-error")).toBeInTheDocument();
    });
    const errorText = screen.getByTestId("editor-project-error").textContent;
    expect(errorText).toMatch(/changed on Drive/);
    expect(errorText).toMatch(/deleted on Drive/);
    // EDL is kept intact even though sources failed.
    expect(readState().tracks).toHaveLength(2);
    expect(readState().clips).toHaveLength(2);
    expect(
      invokeMock.mock.calls.some(([cmd]) => cmd === "audio_editor_open_source"),
    ).toBe(false);
  });

  it("keeps the EDL and shows a clear error when not signed in", async () => {
    installRestoreFixtures();
    tokenMock.getValidToken.mockResolvedValue(null);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    render(<AudioEditorScreen />);
    await waitFor(() => {
      expect(
        screen.getByTestId("editor-track-source-src-271"),
      ).toBeInTheDocument();
    });
    await waitFor(() => {
      expect(screen.getByTestId("editor-project-error")).toHaveTextContent(
        /sign in/i,
      );
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(readState().clips).toHaveLength(2);
    expect(
      invokeMock.mock.calls.some(([cmd]) => cmd === "audio_editor_open_source"),
    ).toBe(false);
  });

  it("reports a corrupt project when primary and backup are unreadable", async () => {
    loadProjectResponse = Promise.reject(
      new Error("project_corrupt: no valid backup"),
    );
    render(<AudioEditorScreen />);
    await waitFor(() => {
      expect(screen.getByTestId("editor-project-error")).toHaveTextContent(
        /Could not restore project/,
      );
    });
    expect(toastMock.showErrorToast).toHaveBeenCalledWith(
      expect.stringMatching(/Could not restore project/),
    );
  });

  it("autosaves restored edits locally as a project document (not an export)", async () => {
    installRestoreFixtures();
    stubDriveMetadata(okMetadata);

    render(<AudioEditorScreen token="test-token" />);
    await waitFor(() => {
      expect(
        screen.getByTestId("editor-track-source-src-271"),
      ).toBeInTheDocument();
    });
    const lanes = installLanes();
    clickLanes(lanes, 100, 12);
    dispatchKey("P", { ctrlKey: true, shiftKey: true });
    const dialog = screen.getByRole("dialog", { name: "Pitch and speed" });
    fireEvent.change(within(dialog).getByLabelText("Speed %"), {
      target: { value: "150" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Done" }));
    interface SavedProject {
      schemaVersion: number;
      episode: number | null;
      sources: Array<{
        id: string;
        name: string;
        md5: string;
        sizeBytes: number;
      }>;
      edl: {
        clips: Array<{
          id: string;
          stretch?: number;
          pitchSemitones?: number;
          formantCompensation?: boolean;
          durationFrames: string;
        }>;
      };
      view: { playheadFrame: string; framesPerPixel: number };
    }
    const latestSaved = (): SavedProject | null => {
      const saveCalls = invokeMock.mock.calls.filter(
        ([cmd]) => cmd === "audio_editor_save_project",
      );
      if (saveCalls.length === 0) return null;
      const args = saveCalls[saveCalls.length - 1]?.[1] as {
        projectJson: string;
      };
      return JSON.parse(args.projectJson) as SavedProject;
    };
    await waitFor(
      () => {
        const saved = latestSaved();
        expect(saved).not.toBeNull();
        expect(
          saved?.edl.clips.find((c) => c.id === "clip-src")?.stretch,
        ).toBeCloseTo(100 / 150, 5);
      },
      { timeout: 2500 },
    );
    const saved = latestSaved();
    expect(saved).not.toBeNull();
    if (!saved) throw new Error("no autosave");
    expect(saved.schemaVersion).toBe(1);
    expect(saved.episode).toBe(271);
    expect(saved.sources).toEqual([
      { id: "dub-271", name: "271_dub.mp3", sizeBytes: 1000, md5: "md5-dub" },
      { id: "src-271", name: "271.flac", sizeBytes: 2000, md5: "md5-src" },
    ]);
    const savedClip = saved.edl.clips.find((c) => c.id === "clip-src");
    expect(savedClip?.stretch).toBeCloseTo(100 / 150, 5);
    expect(savedClip).toMatchObject({
      pitchSemitones: -2.5,
      formantCompensation: true,
    });
    expect(saved.view.framesPerPixel).toBe(300);
    expect(toastMock.showSuccessToast).not.toHaveBeenCalled();
    const configureCalls = invokeMock.mock.calls.filter(
      ([cmd]) => cmd === "audio_editor_engine_configure",
    );
    const lastConfig = (
      configureCalls[configureCalls.length - 1]?.[1] as {
        config: { clips: Array<Record<string, unknown>> };
      }
    ).config;
    expect(lastConfig.clips.find((c) => c.id === "clip-src")).toMatchObject({
      stretch: 100 / 150,
      pitchSemitones: -2.5,
      formantCompensation: true,
    });
  });
});

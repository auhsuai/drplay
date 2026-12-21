// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Edl } from "../../audioEditor/edl";
import { createProjectDocument } from "../../audioEditor/projectStore";
import { TRACK_COLOR_PALETTE } from "../../audioEditor/trackColors";
import { AudioEditorScreen } from "./AudioEditorScreen";
import {
  clickLanes,
  defaultInvoke,
  dispatchKey,
  fixtureState,
  installLanes,
  readState,
  resetFixtures,
} from "./testUtils";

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

beforeEach(() => {
  resetFixtures();
  invokeMock.mockReset();
  invokeMock.mockImplementation((cmd: string, args?: Record<string, unknown>) =>
    defaultInvoke(cmd, args),
  );
  toastMock.showErrorToast.mockReset();
  toastMock.showInfoToast.mockReset();
  toastMock.showSuccessToast.mockReset();
  tokenMock.getValidToken.mockReset();
  tokenMock.getValidToken.mockResolvedValue("test-token");
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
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
    fixtureState.sourceFixtures = {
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
    fixtureState.loadProjectResponse = {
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
    const info = fixtureState.sourceFixtures[id];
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
    fixtureState.loadProjectResponse = {
      ...(fixtureState.loadProjectResponse as Record<string, unknown>),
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
      (fixtureState.loadProjectResponse as { content: string }).content,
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
    fixtureState.loadProjectResponse = {
      ...(fixtureState.loadProjectResponse as Record<string, unknown>),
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
    fixtureState.loadProjectResponse = Promise.reject(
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

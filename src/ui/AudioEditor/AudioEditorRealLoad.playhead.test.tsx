// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetEpisodeStatusStoreForTests } from "../../audioEditor/episodeStatus";
import { engineState } from "./testUtils";
import {
  installRuler,
  openCachedEpisode,
  setupRealLoadEnvironment,
} from "./AudioEditorRealLoad.testUtils";

const invokeMock = vi.fn();
const exportArtifactToDriveMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args) as Promise<unknown>,
}));
vi.mock("../../audioEditor/exportFlow", () => ({
  exportArtifactToDrive: (...args: unknown[]) =>
    exportArtifactToDriveMock(...args) as Promise<unknown>,
}));
vi.mock("../../utils/errorLog", () => ({
  captureError: vi.fn().mockResolvedValue(undefined),
}));
// The dashboard now validates stored folder ids through Drive on open.
vi.mock("../../utils/apiClient", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../utils/apiClient")>();
  return {
    ...actual,
    fetchWithAuth: vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ error: {} }), { status: 404 }),
      ),
  };
});
vi.mock("../../utils/simpleToast", () => ({
  showErrorToast: vi.fn(),
  showSuccessToast: vi.fn(),
  showInfoToast: vi.fn(),
}));
vi.mock("../../utils/tokenRefresh", () => ({
  getValidToken: vi.fn().mockResolvedValue("test-token"),
}));
vi.mock("../../audioEditor/episodeScan", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../audioEditor/episodeScan")>();
  return {
    ...actual,
    scanEpisodes: vi.fn(
      (input: { sourceFolderId: string; dubFolderId: string }) => {
        const cached = actual.loadEpisodeCache(
          input.sourceFolderId,
          input.dubFolderId,
        );
        if (!cached) return Promise.reject(new Error("no cache"));
        return Promise.resolve(cached);
      },
    ),
  };
});

beforeEach(() => {
  setupRealLoadEnvironment({ invokeMock, exportArtifactToDriveMock });
});

afterEach(() => {
  cleanup();
  resetEpisodeStatusStoreForTests();
  vi.clearAllMocks();
});

describe("AudioEditorScreen real episode loading", () => {
  it("drags the playhead while paused, clamps to project end, and plays from the dropped frame", async () => {
    await openCachedEpisode();
    const ruler = installRuler();
    const committed = screen.getByTestId("editor-playhead-frame");
    expect(committed).toHaveTextContent("0");

    // Drag far right: preview clamps to project duration (192000), cancel restores 0.
    fireEvent.pointerDown(ruler, {
      button: 0,
      pointerId: 1,
      clientX: 0,
      clientY: 20,
    });
    fireEvent.pointerMove(ruler, {
      pointerId: 1,
      clientX: 5000,
      clientY: 20,
    });
    expect(ruler).toHaveAttribute("data-playhead-frame", "192000");
    fireEvent.pointerCancel(ruler, { pointerId: 1 });
    expect(committed).toHaveTextContent("0");

    // Drag A=0 -> B=72000 frames (120px at 600 frames/px).
    fireEvent.pointerDown(ruler, {
      button: 0,
      pointerId: 2,
      clientX: 0,
      clientY: 20,
    });
    fireEvent.pointerMove(ruler, {
      pointerId: 2,
      clientX: 120,
      clientY: 20,
    });
    expect(ruler).toHaveAttribute("data-playhead-frame", "72000");
    expect(committed).toHaveTextContent("0");
    fireEvent.pointerUp(ruler, {
      pointerId: 2,
      clientX: 120,
      clientY: 20,
    });
    expect(committed).toHaveTextContent("72000");
    const seekCalls = invokeMock.mock.calls.filter(
      ([cmd]) => cmd === "audio_editor_engine_seek",
    );
    expect(seekCalls[seekCalls.length - 1]?.[1]).toEqual({ frame: 72000 });

    // Space plays from the dropped frame, not from 0 or the selection.
    fireEvent.keyDown(window, { key: " " });
    await waitFor(() => {
      expect(
        invokeMock.mock.calls.some(
          ([cmd]) => cmd === "audio_editor_engine_play",
        ),
      ).toBe(true);
    });
    const playCalls = invokeMock.mock.calls.filter(
      ([cmd]) => cmd === "audio_editor_engine_play",
    );
    expect(playCalls[playCalls.length - 1]?.[1]).toEqual({
      startFrame: 72000,
      endFrame: 192000,
    });
  });

  it("drags the playhead while playing, previews under the pointer, and seeks the engine on release", async () => {
    await openCachedEpisode();
    const originalImpl = invokeMock.getMockImplementation() as (
      cmd: string,
      args?: Record<string, unknown>,
    ) => unknown;
    invokeMock.mockImplementation(
      (cmd: string, args?: Record<string, unknown>) => {
        if (cmd === "audio_editor_engine_state") {
          return Promise.resolve(engineState(0, true));
        }
        return originalImpl(cmd, args);
      },
    );
    const ruler = installRuler();
    const committed = screen.getByTestId("editor-playhead-frame");
    const workspace = screen.getByTestId("editor-workspace");

    fireEvent.keyDown(window, { key: " " });
    await waitFor(() => {
      expect(workspace).toHaveAttribute("data-playing", "true");
    });
    expect(
      invokeMock.mock.calls.some(([cmd]) => cmd === "audio_editor_engine_play"),
    ).toBe(true);

    // Playing handle oscillates within x=0..16px between 200ms polls, so
    // x=6 stays inside the handle hit area at any phase.
    fireEvent.pointerMove(ruler, { pointerId: 1, clientX: 6, clientY: 20 });
    expect(ruler.style.cursor).toBe("grab");
    fireEvent.pointerDown(ruler, {
      button: 0,
      pointerId: 1,
      clientX: 6,
      clientY: 20,
    });
    expect(ruler.style.cursor).toBe("grabbing");
    const seeksBeforeDrag = invokeMock.mock.calls.filter(
      ([cmd]) => cmd === "audio_editor_engine_seek",
    ).length;

    fireEvent.pointerMove(ruler, {
      pointerId: 1,
      clientX: 126,
      clientY: 20,
    });
    expect(ruler).toHaveAttribute("data-playhead-frame", "75600");
    expect(ruler.style.cursor).toBe("grabbing");
    expect(
      invokeMock.mock.calls.filter(
        ([cmd]) => cmd === "audio_editor_engine_seek",
      ).length,
    ).toBe(seeksBeforeDrag);
    expect(workspace).toHaveAttribute("data-playing", "true");

    fireEvent.pointerUp(ruler, {
      pointerId: 1,
      clientX: 126,
      clientY: 20,
    });
    expect(committed).toHaveTextContent("75600");
    expect(ruler).toHaveAttribute("data-playhead-dragging", "false");
    expect(ruler).toHaveAttribute("data-playhead-frame", "75600");
    expect(ruler.style.cursor).toBe("grab");
    expect(document.body.style.cursor).toBe("");
    const seekCalls = invokeMock.mock.calls.filter(
      ([cmd]) => cmd === "audio_editor_engine_seek",
    );
    expect(seekCalls.length).toBe(seeksBeforeDrag + 1);
    expect(seekCalls[seekCalls.length - 1]?.[1]).toEqual({ frame: 75600 });
    expect(workspace).toHaveAttribute("data-playing", "true");
  });
});

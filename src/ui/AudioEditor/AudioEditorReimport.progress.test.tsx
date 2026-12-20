// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadEditorSettings } from "../../audioEditor/settings";
import { AudioEditorScreen } from "./AudioEditorScreen";
import {
  buildSavedProject,
  disableEditorSettings,
  installInvoke,
  progressValue,
  readEdlState,
} from "./AudioEditorReimport.testUtils";
import { dispatchKey } from "./testUtils";

const invokeMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args) as Promise<unknown>,
}));
vi.mock("../../utils/errorLog", () => ({
  captureError: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../utils/simpleToast", () => ({
  showErrorToast: vi.fn(),
  showSuccessToast: vi.fn(),
  showInfoToast: vi.fn(),
}));
vi.mock("../../utils/tokenRefresh", () => ({
  getValidToken: vi.fn().mockResolvedValue("test-token"),
}));
vi.mock("../../utils/driveHttp", () => ({
  driveFetch: vi.fn((url: string) => {
    const id = url.includes("dub-271") ? "dub-271" : "src-271";
    const body =
      id === "dub-271"
        ? { id, size: "1000", md5Checksum: "md5-dub-271", trashed: false }
        : { id, size: "2000", md5Checksum: "md5-src-271", trashed: false };
    return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
  }),
}));

beforeEach(() => {
  invokeMock.mockReset();
  disableEditorSettings();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("workspace reimport after TTL cleanup", () => {
  it("blocks the workspace with Reimporting... progress and preserves saved EDL edits", async () => {
    const { docJson } = buildSavedProject();
    const harness = installInvoke(invokeMock, {
      projectJson: docJson,
      localComplete: false,
      holdDownloads: true,
    });
    render(<AudioEditorScreen token="test-token" />);

    const dialog = await screen.findByRole("dialog", {
      name: "Reimporting workspace files",
    });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(within(dialog).getByText("Reimporting...")).toBeInTheDocument();
    expect(within(dialog).queryByRole("button")).toBeNull();
    const progress = within(dialog).getByRole("progressbar", {
      name: "Reimport progress",
    });
    expect(progress).toHaveAttribute("aria-valuenow", "0");
    const edlBefore = readEdlState();

    // Workspace shortcuts and Escape are blocked while reimporting.
    dispatchKey("E", { ctrlKey: true, shiftKey: true });
    dispatchKey(" ", {});
    dispatchKey("Escape", {});
    expect(
      invokeMock.mock.calls.some(([cmd]) => cmd === "audio_editor_engine_play"),
    ).toBe(false);
    expect(
      screen.getByRole("dialog", { name: "Reimporting workspace files" }),
    ).toBeInTheDocument();
    expect(
      invokeMock.mock.calls.some(
        ([cmd]) => cmd === "audio_editor_render_export",
      ),
    ).toBe(false);

    // Progress advances per actual downloaded chunk (4 chunks total).
    await harness.resolveDownload("src-271", 0);
    await waitFor(() => {
      expect(progressValue("Reimport progress")).toBe("25");
    });
    await harness.resolveDownload("dub-271", 0);
    await waitFor(() => {
      expect(progressValue("Reimport progress")).toBe("50");
    });
    expect(
      screen.getByRole("dialog", { name: "Reimporting workspace files" }),
    ).toBeInTheDocument();

    await harness.resolveDownload("src-271", 1);
    await harness.resolveDownload("dub-271", 1);

    // Modal closes, notice appears (both flags false), EDL/edit state is unchanged.
    const notice = await screen.findByRole("dialog", {
      name: "Workspace cleanup notice",
    });
    expect(
      screen.queryByRole("dialog", { name: "Reimporting workspace files" }),
    ).toBeNull();
    expect(notice).toHaveAttribute("aria-modal", "true");
    expect(readEdlState()).toEqual(edlBefore);
    const state = readEdlState() as {
      clips: Array<{ id: string; name: string; offsetFrames: string }>;
      selection: unknown;
    };
    expect(state.clips).toHaveLength(2);
    expect(state.clips[0]).toMatchObject({
      id: "clip-src-1",
      name: "271 cut",
      offsetFrames: "12000",
    });
    expect(state.clips[1]).toMatchObject({
      id: "clip-dub-1",
      name: "271 dub join",
      offsetFrames: "6000",
    });
    expect(state.selection).not.toBeNull();
    expect(
      invokeMock.mock.calls.some(
        ([cmd]) => cmd === "audio_editor_engine_configure",
      ),
    ).toBe(true);
    expect(
      invokeMock.mock.calls.some(
        ([cmd]) => cmd === "audio_editor_build_peaks_step",
      ),
    ).toBe(true);

    // OK without ticking only closes the notice; no settings are changed.
    fireEvent.click(within(notice).getByRole("button", { name: "OK" }));
    expect(
      screen.queryByRole("dialog", { name: "Workspace cleanup notice" }),
    ).toBeNull();
    expect(loadEditorSettings()).toMatchObject({
      workspaceRetention: "5m",
      workspaceRetentionTouched: false,
      workspaceRetentionNoticeDismissed: false,
    });
    // Playback shortcut works again after the modal closes.
    dispatchKey(" ", {});
    await waitFor(() => {
      expect(
        invokeMock.mock.calls.some(
          ([cmd]) => cmd === "audio_editor_engine_play",
        ),
      ).toBe(true);
    });
  });

  it("shows a clear error, keeps EDL, and succeeds on Retry", async () => {
    const { docJson } = buildSavedProject();
    installInvoke(invokeMock, {
      projectJson: docJson,
      localComplete: false,
      failOnce: {
        sourceId: "dub-271",
        chunkIndex: 0,
        code: "forbidden",
        message: "Drive denied access (403)",
      },
    });
    render(<AudioEditorScreen token="test-token" />);

    const errorDialog = await screen.findByRole("dialog", {
      name: "Reimport failed",
    });
    expect(errorDialog).toHaveAttribute("aria-modal", "true");
    expect(within(errorDialog).getByRole("alert")).toHaveTextContent(
      "271-dub.mp3: Drive denied access (403)",
    );
    expect(
      screen.queryByRole("dialog", { name: "Workspace cleanup notice" }),
    ).toBeNull();
    expect(
      screen.queryByRole("dialog", { name: "Reimporting workspace files" }),
    ).toBeNull();
    const edlBefore = readEdlState();
    const retry = within(errorDialog).getByRole("button", { name: "Retry" });
    expect(
      within(errorDialog).queryByRole("button", { name: "Cancel" }),
    ).toBeNull();

    fireEvent.click(retry);
    const notice = await screen.findByRole("dialog", {
      name: "Workspace cleanup notice",
    });
    expect(notice).toBeInTheDocument();
    expect(
      screen.queryByRole("dialog", { name: "Reimport failed" }),
    ).toBeNull();
    expect(readEdlState()).toEqual(edlBefore);
    expect(
      invokeMock.mock.calls.some(
        ([cmd]) => cmd === "audio_editor_engine_configure",
      ),
    ).toBe(true);
  });
});

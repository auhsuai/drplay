// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetEpisodeStatusStoreForTests } from "../../audioEditor/episodeStatus";
import { loadDashboardSettings, saveDashboardSettings } from "../../audioEditor/settings";
import { getEpisodeStatus } from "../../audioEditor/episodeStatus";
import { showSuccessToast } from "../../utils/simpleToast";
import { AudioEditorScreen } from "./AudioEditorScreen";
import {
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
  it("exports the loaded episode directly with dashboard settings and Ctrl+Shift+E without a dialog", async () => {
    saveDashboardSettings({
      ...loadDashboardSettings(),
      sourceFolderId: "src-folder",
      dubFolderId: "dub-folder",
      exportFolderId: "out-folder",
      namePrefix: "ok_",
    });
    render(<AudioEditorScreen token="test-token" />);
    fireEvent.click(screen.getByRole("button", { name: /Dashboard/ }));
    const openButton = await screen.findByRole("button", {
      name: "Open episode 271",
    });
    fireEvent.click(openButton);
    await waitFor(() => {
      expect(
        screen.getByTestId("editor-track-dub-dub-271"),
      ).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Export" }));
    await waitFor(() => {
      expect(exportArtifactToDriveMock).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    const renderCall = invokeMock.mock.calls.find(
      ([cmd]) => cmd === "audio_editor_render_export",
    );
    const renderArgs = renderCall?.[1] as
      | {
          request: {
            options: { format: string; channels: string; sampleRate: number };
          };
        }
      | undefined;
    expect(renderArgs?.request.options).toMatchObject({
      format: "mp3",
      channels: "mono",
      sampleRate: 44100,
    });
    const uploadArgs = exportArtifactToDriveMock.mock.calls[0]?.[0] as
      | {
          fileName: string;
          parentId: string;
          artifact: { path: string };
        }
      | undefined;
    expect(uploadArgs?.fileName).toBe("ok_271.mp3");
    expect(uploadArgs?.parentId).toBe("out-folder");
    expect(uploadArgs?.artifact.path).toBe("C:/cache/exports/export-1.mp3");
    expect(showSuccessToast).toHaveBeenCalledWith("Exported ok_271.mp3");

    fireEvent.keyDown(window, {
      key: "E",
      ctrlKey: true,
      shiftKey: true,
    });
    await waitFor(() => {
      expect(exportArtifactToDriveMock).toHaveBeenCalledTimes(2);
    });
  });

  it("tracks episode status from real open, edit, undo/redo and Drive-confirmed export events", async () => {
    saveDashboardSettings({
      ...loadDashboardSettings(),
      sourceFolderId: "src-folder",
      dubFolderId: "dub-folder",
      exportFolderId: "out-folder",
    });
    await openCachedEpisode();
    await waitFor(() => {
      expect(getEpisodeStatus(271)).toBe("opened");
    });

    // Monitoring volume slider is not an edit.
    const slider = screen.getAllByRole("slider")[0];
    if (!slider) throw new Error("volume slider missing");
    fireEvent.change(slider, { target: { value: "-6" } });
    expect(getEpisodeStatus(271)).toBe("opened");

    // Selection alone is not an edit; duplicate is.
    fireEvent.keyDown(window, { key: "a", ctrlKey: true });
    expect(getEpisodeStatus(271)).toBe("opened");
    fireEvent.keyDown(window, { key: "d", ctrlKey: true });
    expect(getEpisodeStatus(271)).toBe("edited");

    // Undo back to baseline reverts to opened; redo edits again.
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(getEpisodeStatus(271)).toBe("opened");
    fireEvent.keyDown(window, { key: "z", ctrlKey: true, shiftKey: true });
    expect(getEpisodeStatus(271)).toBe("edited");

    // Drive-confirmed export promotes to exported.
    fireEvent.click(screen.getByRole("button", { name: "Export" }));
    await waitFor(() => {
      expect(getEpisodeStatus(271)).toBe("exported");
    });

    // Editing after export goes to edited_after_export; undo returns to exported.
    fireEvent.keyDown(window, { key: "a", ctrlKey: true });
    fireEvent.keyDown(window, { key: "d", ctrlKey: true });
    expect(getEpisodeStatus(271)).toBe("edited_after_export");
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(getEpisodeStatus(271)).toBe("exported");
  });

  it("keeps the previous status when export fails or is skipped", async () => {
    saveDashboardSettings({
      ...loadDashboardSettings(),
      sourceFolderId: "src-folder",
      dubFolderId: "dub-folder",
      exportFolderId: "out-folder",
    });
    await openCachedEpisode();
    await waitFor(() => {
      expect(getEpisodeStatus(271)).toBe("opened");
    });
    fireEvent.keyDown(window, { key: "a", ctrlKey: true });
    fireEvent.keyDown(window, { key: "d", ctrlKey: true });
    expect(getEpisodeStatus(271)).toBe("edited");

    exportArtifactToDriveMock.mockRejectedValueOnce(new Error("drive down"));
    fireEvent.click(screen.getByRole("button", { name: "Export" }));
    await waitFor(() => {
      expect(exportArtifactToDriveMock).toHaveBeenCalledTimes(1);
    });
    expect(getEpisodeStatus(271)).toBe("edited");

    exportArtifactToDriveMock.mockResolvedValueOnce({
      status: "skipped",
      reason: "duplicate-name",
    });
    fireEvent.click(screen.getByRole("button", { name: "Export" }));
    await waitFor(() => {
      expect(exportArtifactToDriveMock).toHaveBeenCalledTimes(2);
    });
    expect(getEpisodeStatus(271)).toBe("edited");
  });
});

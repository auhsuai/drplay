// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetEpisodeStatusStoreForTests } from "../../audioEditor/episodeStatus";
import { loadDashboardSettings, saveDashboardSettings } from "../../audioEditor/settings";
import { saveEpisodeCache } from "../../audioEditor/episodeScan";
import { AudioEditorScreen } from "./AudioEditorScreen";
import { setupRealLoadEnvironment } from "./AudioEditorRealLoad.testUtils";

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
  it("keeps the open episode selected on dashboard and moves selected when switching episodes", async () => {
    saveDashboardSettings({
      ...loadDashboardSettings(),
      sourceFolderId: "src-folder",
      dubFolderId: "dub-folder",
      exportFolderId: "out-folder",
    });
    saveEpisodeCache({
      sourceFolderId: "src-folder",
      dubFolderId: "dub-folder",
      scannedAt: 1000,
      episodes: [
        {
          episode: 271,
          source: {
            id: "src-271",
            name: "271.flac",
            mimeType: "audio/flac",
            sizeBytes: 2000,
            md5: "md5-src-271",
          },
          dub: {
            id: "dub-271",
            name: "271_dub.mp3",
            mimeType: "audio/mpeg",
            sizeBytes: 1000,
            md5: "md5-dub-271",
          },
          issues: [],
        },
        {
          episode: 272,
          source: {
            id: "src-272",
            name: "272.flac",
            mimeType: "audio/flac",
            sizeBytes: 2000,
            md5: "md5-src-272",
          },
          dub: {
            id: "dub-272",
            name: "272_dub.mp3",
            mimeType: "audio/mpeg",
            sizeBytes: 1000,
            md5: "md5-dub-272",
          },
          issues: [],
        },
      ],
    });
    render(<AudioEditorScreen token="test-token" />);
    fireEvent.click(screen.getByRole("button", { name: /Dashboard/ }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Open episode 271" }),
    );
    await waitFor(() => {
      expect(
        screen.getByTestId("editor-track-source-src-271"),
      ).toBeInTheDocument();
    });
    await waitFor(() => {
      expect(screen.queryByTestId("editor-loading-status")).toBeNull();
    });

    fireEvent.click(screen.getByRole("button", { name: /Dashboard/ }));
    expect(await screen.findByTestId("episode-row-271")).toHaveAttribute(
      "data-selected",
      "true",
    );
    expect(screen.getByTestId("episode-row-272")).toHaveAttribute(
      "data-selected",
      "false",
    );

    fireEvent.click(screen.getByTestId("episode-row-272"));
    await waitFor(() => {
      expect(
        screen.getByTestId("editor-track-source-src-272"),
      ).toBeInTheDocument();
    });
    await waitFor(() => {
      expect(screen.queryByTestId("editor-loading-status")).toBeNull();
    });

    fireEvent.click(screen.getByRole("button", { name: /Dashboard/ }));
    expect(await screen.findByTestId("episode-row-272")).toHaveAttribute(
      "data-selected",
      "true",
    );
    expect(screen.getByTestId("episode-row-271")).toHaveAttribute(
      "data-selected",
      "false",
    );
    expect(screen.getByTestId("episode-row-271").className).not.toContain(
      "bg-brand-primary/10",
    );
    expect(screen.getByTestId("episode-row-272").className).toContain(
      "bg-brand-primary/10",
    );
  });

  it("clears the selected row when loading another episode closes the previous project", async () => {
    saveDashboardSettings({
      ...loadDashboardSettings(),
      sourceFolderId: "src-folder",
      dubFolderId: "dub-folder",
      exportFolderId: "out-folder",
    });
    saveEpisodeCache({
      sourceFolderId: "src-folder",
      dubFolderId: "dub-folder",
      scannedAt: 1000,
      episodes: [
        {
          episode: 271,
          source: {
            id: "src-271",
            name: "271.flac",
            mimeType: "audio/flac",
            sizeBytes: 2000,
            md5: "md5-src-271",
          },
          dub: {
            id: "dub-271",
            name: "271_dub.mp3",
            mimeType: "audio/mpeg",
            sizeBytes: 1000,
            md5: "md5-dub-271",
          },
          issues: [],
        },
        {
          episode: 272,
          source: {
            id: "src-272",
            name: "272.flac",
            mimeType: "audio/flac",
            sizeBytes: 2000,
            md5: "md5-src-272",
          },
          dub: {
            id: "dub-272",
            name: "272_dub.mp3",
            mimeType: "audio/mpeg",
            sizeBytes: 1000,
            md5: "md5-dub-272",
          },
          issues: [],
        },
      ],
    });
    render(<AudioEditorScreen token="test-token" />);
    fireEvent.click(screen.getByRole("button", { name: /Dashboard/ }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Open episode 271" }),
    );
    await waitFor(() => {
      expect(
        screen.getByTestId("editor-track-source-src-271"),
      ).toBeInTheDocument();
    });
    await waitFor(() => {
      expect(screen.queryByTestId("editor-loading-status")).toBeNull();
    });
    fireEvent.click(screen.getByRole("button", { name: /Dashboard/ }));
    expect(await screen.findByTestId("episode-row-271")).toHaveAttribute(
      "data-selected",
      "true",
    );

    const originalImpl = invokeMock.getMockImplementation() as (
      cmd: string,
      args?: Record<string, unknown>,
    ) => unknown;
    invokeMock.mockImplementation(
      (cmd: string, args?: Record<string, unknown>) => {
        if (
          cmd === "audio_editor_open_source" &&
          args?.sourceId === "src-272"
        ) {
          return Promise.reject(new Error("metadata failed"));
        }
        return originalImpl(cmd, args);
      },
    );

    fireEvent.click(screen.getByTestId("episode-row-272"));
    await waitFor(() => {
      expect(screen.queryByTestId("editor-loading-status")).toBeNull();
    });
    fireEvent.click(screen.getByRole("button", { name: /Dashboard/ }));
    expect(await screen.findByTestId("episode-row-271")).toHaveAttribute(
      "data-selected",
      "false",
    );
    expect(screen.getByTestId("episode-row-272")).toHaveAttribute(
      "data-selected",
      "false",
    );
  });
});

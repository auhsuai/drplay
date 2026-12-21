// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_EDITOR_SETTINGS,
  EDITOR_SETTINGS_KEY,
  loadEditorSettings,
} from "../../audioEditor/settings";
import { AudioEditorScreen } from "./AudioEditorScreen";
import {
  buildSavedProject,
  disableEditorSettings,
  installInvoke,
  readEdlState,
} from "./AudioEditorReimport.testUtils";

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
  it("persists Don't show again via Cancel and suppresses the notice on later reimports", async () => {
    const { docJson } = buildSavedProject();
    installInvoke(invokeMock, { projectJson: docJson, localComplete: false });
    const view = render(<AudioEditorScreen token="test-token" />);
    const notice = await screen.findByRole("dialog", {
      name: "Workspace cleanup notice",
    });
    fireEvent.click(
      within(notice).getByRole("checkbox", { name: "Don't show again" }),
    );
    fireEvent.click(within(notice).getByRole("button", { name: "Cancel" }));
    expect(
      screen.queryByRole("dialog", { name: "Workspace cleanup notice" }),
    ).toBeNull();
    expect(loadEditorSettings()).toMatchObject({
      workspaceRetentionTouched: false,
      workspaceRetentionNoticeDismissed: true,
    });
    expect(
      JSON.parse(localStorage.getItem(EDITOR_SETTINGS_KEY) ?? "{}"),
    ).toMatchObject({ workspaceRetentionNoticeDismissed: true });

    view.unmount();
    invokeMock.mockReset();
    installInvoke(invokeMock, { projectJson: docJson, localComplete: false });
    render(<AudioEditorScreen token="test-token" />);
    await waitFor(() => {
      expect(
        invokeMock.mock.calls.some(
          ([cmd]) => cmd === "audio_editor_engine_configure",
        ),
      ).toBe(true);
    });
    expect(
      screen.queryByRole("dialog", { name: "Workspace cleanup notice" }),
    ).toBeNull();
    expect(
      screen.queryByRole("dialog", { name: "Reimporting workspace files" }),
    ).toBeNull();
  });

  it("suppresses the notice when retention was already touched or dismissed", async () => {
    for (const flag of [
      {
        workspaceRetentionTouched: true,
        workspaceRetentionNoticeDismissed: false,
      },
      {
        workspaceRetentionTouched: false,
        workspaceRetentionNoticeDismissed: true,
      },
    ]) {
      cleanup();
      invokeMock.mockReset();
      localStorage.setItem(
        EDITOR_SETTINGS_KEY,
        JSON.stringify({ ...DEFAULT_EDITOR_SETTINGS, ...flag }),
      );
      const { docJson } = buildSavedProject();
      installInvoke(invokeMock, { projectJson: docJson, localComplete: false });
      render(<AudioEditorScreen token="test-token" />);
      await waitFor(() => {
        expect(
          invokeMock.mock.calls.some(
            ([cmd]) => cmd === "audio_editor_engine_configure",
          ),
        ).toBe(true);
      });
      expect(
        screen.queryByRole("dialog", { name: "Workspace cleanup notice" }),
      ).toBeNull();
      expect(
        screen.queryByRole("dialog", { name: "Reimporting workspace files" }),
      ).toBeNull();
    }
  });

  it("reports missing metadata inside the blocking modal without losing EDL", async () => {
    const { docJson } = buildSavedProject({ missingDubMeta: true });
    installInvoke(invokeMock, { projectJson: docJson, localComplete: false });
    render(<AudioEditorScreen token="test-token" />);
    const errorDialog = await screen.findByRole("dialog", {
      name: "Reimport failed",
    });
    expect(within(errorDialog).getByRole("alert")).toHaveTextContent(
      /Missing source metadata/i,
    );
    expect(within(errorDialog).getByRole("alert")).toHaveTextContent("dub-271");
    expect(
      within(errorDialog).getByRole("button", { name: "Retry" }),
    ).toBeInTheDocument();
    const state = readEdlState() as { clips: unknown[] };
    expect(state.clips).toHaveLength(2);
    expect(
      screen.queryByRole("dialog", { name: "Workspace cleanup notice" }),
    ).toBeNull();
  });

  it("skips reimport and notice when local files are still complete", async () => {
    const { docJson } = buildSavedProject();
    installInvoke(invokeMock, { projectJson: docJson, localComplete: true });
    render(<AudioEditorScreen token="test-token" />);
    await waitFor(() => {
      expect(
        invokeMock.mock.calls.some(
          ([cmd]) => cmd === "audio_editor_engine_configure",
        ),
      ).toBe(true);
    });
    expect(
      screen.queryByRole("dialog", { name: "Reimporting workspace files" }),
    ).toBeNull();
    expect(
      screen.queryByRole("dialog", { name: "Workspace cleanup notice" }),
    ).toBeNull();
    expect(
      invokeMock.mock.calls.some(
        ([cmd]) => cmd === "audio_editor_download_chunk",
      ),
    ).toBe(false);
    const state = readEdlState() as { clips: unknown[] };
    expect(state.clips).toHaveLength(2);
  });
});

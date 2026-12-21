// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { open } from "@tauri-apps/plugin-dialog";
import { enqueueUploads } from "../../utils/uploadQueue";
import { showErrorToast, showInfoToast } from "../../utils/simpleToast";
import { startFolderUpload } from "../../utils/uploadFolderBatch";
import { UploadButton } from "./UploadButton";
import en from "../../locales/en/translation.json";
import {
  FOLDER_PATH,
  cleanupUploadButtonMocks,
  menuTrigger,
  pickerButton,
  setupUploadButtonMocks,
} from "./UploadButton.testUtils";

const { counts } = vi.hoisted(() => ({
  counts: { activeCount: 0, failedCount: 0 },
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), Channel: vi.fn() }));

vi.mock("../../utils/uploadQueue", () => ({
  enqueueUploads: vi.fn(() => []),
}));

vi.mock("../../hooks/useUploadCounts", () => ({
  useUploadCounts: () => ({
    activeCount: counts.activeCount,
    failedCount: counts.failedCount,
  }),
}));

vi.mock("../../utils/uploadPanelRequest", () => ({
  requestUploadPanel: vi.fn(),
}));

vi.mock("../../utils/uploadFolderBatch", () => ({
  startFolderUpload: vi.fn(),
}));

vi.mock("../../store/driveStore", () => ({
  useDriveStore: { getState: () => ({ currentFolderId: "FOLDER-1" }) },
}));

vi.mock("../../utils/simpleToast", () => ({
  showErrorToast: vi.fn(),
  showSuccessToast: vi.fn(),
  showInfoToast: vi.fn(),
}));

vi.mock("react-i18next", async () => {
  const { translate } = await import("./UploadButton.testUtils");
  return {
    useTranslation: () => ({ t: translate }),
  };
});

function counts_set(active: number, failed: number): void {
  counts.activeCount = active;
  counts.failedCount = failed;
}

beforeEach(() => {
  counts_set(0, 0);
  setupUploadButtonMocks();
});

afterEach(() => {
  cleanup();
  cleanupUploadButtonMocks();
});

describe("UploadButton — folder half", () => {
  /** Opens the menu and activates the folder row (the only route in the UI). */
  function clickFolderRow(): void {
    fireEvent.click(menuTrigger());
    fireEvent.click(screen.getByRole("menuitem", { name: "Upload folder" }));
  }

  it("opens a directory dialog and queues the tree into the open folder", async () => {
    vi.mocked(open).mockResolvedValue(FOLDER_PATH);
    vi.mocked(startFolderUpload).mockResolvedValue({
      enqueued: 3,
      skippedFiles: 0,
      skippedEntries: 0,
      truncated: false,
      createdFolders: 2,
    });
    render(<UploadButton />);

    clickFolderRow();

    await waitFor(() => {
      expect(vi.mocked(startFolderUpload)).toHaveBeenCalledTimes(1);
    });
    // A directory picker, single selection: the tree is walked in Rust.
    expect(vi.mocked(open)).toHaveBeenCalledWith({
      directory: true,
      multiple: false,
    });
    expect(vi.mocked(startFolderUpload)).toHaveBeenCalledWith(
      FOLDER_PATH,
      "FOLDER-1",
    );
    // Queued, not uploaded: the toast counts what the panel will show.
    expect(vi.mocked(showInfoToast)).toHaveBeenCalledWith(
      "Added 3 files from the folder",
    );
    expect(vi.mocked(showErrorToast)).not.toHaveBeenCalled();
    // The menu closes and the file picker never runs.
    expect(screen.queryByRole("menu")).toBeNull();
    expect(enqueueUploads).not.toHaveBeenCalled();
  });

  it("says so when the folder has nothing uploadable, with the skip count", async () => {
    vi.mocked(open).mockResolvedValue(FOLDER_PATH);
    vi.mocked(startFolderUpload).mockResolvedValue({
      enqueued: 0,
      skippedFiles: 2,
      skippedEntries: 1,
      truncated: false,
      createdFolders: 0,
    });
    render(<UploadButton />);

    clickFolderRow();

    await waitFor(() => {
      expect(vi.mocked(showInfoToast)).toHaveBeenCalledTimes(1);
    });
    expect(vi.mocked(showInfoToast)).toHaveBeenCalledWith(
      "That folder has no files that can be uploaded · Skipped 3 unsupported items",
    );
    expect(vi.mocked(showErrorToast)).not.toHaveBeenCalled();
  });

  it("appends the truncation note when the scan stopped early", async () => {
    vi.mocked(open).mockResolvedValue(FOLDER_PATH);
    vi.mocked(startFolderUpload).mockResolvedValue({
      enqueued: 1,
      skippedFiles: 0,
      skippedEntries: 0,
      truncated: true,
      createdFolders: 0,
    });
    render(<UploadButton />);

    clickFolderRow();

    await waitFor(() => {
      expect(vi.mocked(showInfoToast)).toHaveBeenCalledWith(
        "Added 1 file from the folder · The folder is too large, so only part of it was scanned",
      );
    });
  });

  it("keeps the engine's own sentence for an engine error code", async () => {
    vi.mocked(open).mockResolvedValue(FOLDER_PATH);
    vi.mocked(startFolderUpload).mockRejectedValue(
      Object.assign(new Error("auth"), { code: "auth" }),
    );
    render(<UploadButton />);

    clickFolderRow();

    await waitFor(() => {
      expect(vi.mocked(showErrorToast)).toHaveBeenCalledWith(
        en.upload.errors.auth,
      );
    });
    expect(vi.mocked(showInfoToast)).not.toHaveBeenCalled();
  });

  it("falls back to the folder sentence for a failure with no known code", async () => {
    vi.mocked(open).mockResolvedValue(FOLDER_PATH);
    vi.mocked(startFolderUpload).mockRejectedValue(new Error("boom"));
    render(<UploadButton />);

    clickFolderRow();

    await waitFor(() => {
      expect(vi.mocked(showErrorToast)).toHaveBeenCalledWith(
        en.upload.folder_scan_failed,
      );
    });
  });

  it("does nothing when the directory dialog is cancelled", async () => {
    vi.mocked(open).mockResolvedValue(null);
    render(<UploadButton />);

    clickFolderRow();

    await waitFor(() => {
      expect(vi.mocked(open)).toHaveBeenCalledTimes(1);
    });
    expect(startFolderUpload).not.toHaveBeenCalled();
    expect(showInfoToast).not.toHaveBeenCalled();
    expect(showErrorToast).not.toHaveBeenCalled();
  });

  it("ignores a second click while the folder dialog is still open", async () => {
    let resolveOpen: (value: string | null) => void = () => {};
    vi.mocked(open).mockImplementation(
      () =>
        new Promise<string | null>((resolve) => {
          resolveOpen = resolve;
        }),
    );
    render(<UploadButton />);

    clickFolderRow();
    fireEvent.click(pickerButton());

    await waitFor(() => {
      expect(vi.mocked(open)).toHaveBeenCalledTimes(1);
    });

    await act(async () => {
      resolveOpen(null);
      await Promise.resolve();
    });
    expect(startFolderUpload).not.toHaveBeenCalled();
  });
});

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
import { showErrorToast } from "../../utils/simpleToast";
import { UploadButton } from "./UploadButton";
import en from "../../locales/en/translation.json";
import {
  PATH_A,
  PATH_B,
  cleanupUploadButtonMocks,
  pickerButton,
  setupUploadButtonMocks,
  statSizes,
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

describe("UploadButton — picker half", () => {
  it("keeps an accessible name plus a hover tooltip on the icon-only half", () => {
    render(<UploadButton />);

    const button = pickerButton();
    expect(button.textContent).toBe("");
    expect(button.querySelector("svg")).not.toBeNull();
    expect(button.getAttribute("aria-label")).toBe("Add files");
    expect(button.getAttribute("title")).toBe("Add files");
  });

  it("opens the picker with multiple selection and no file-type filter", async () => {
    vi.mocked(open).mockResolvedValue(null);
    render(<UploadButton />);

    fireEvent.click(pickerButton());

    await waitFor(() => {
      expect(vi.mocked(open)).toHaveBeenCalledTimes(1);
    });
    expect(vi.mocked(open)).toHaveBeenCalledWith({
      multiple: true,
      directory: false,
    });
    expect(vi.mocked(open).mock.calls[0]?.[0]).not.toHaveProperty("filters");
    expect(enqueueUploads).not.toHaveBeenCalled();
    expect(showErrorToast).not.toHaveBeenCalled();
    // One click on the picker must never open the menu as a side effect.
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("probes every picked file and enqueues them into the open folder", async () => {
    vi.mocked(open).mockResolvedValue([PATH_A, PATH_B]);
    render(<UploadButton />);

    fireEvent.click(pickerButton());

    await waitFor(() => {
      expect(enqueueUploads).toHaveBeenCalledTimes(1);
    });
    expect(enqueueUploads).toHaveBeenCalledWith(
      [
        {
          filePath: PATH_A,
          fileName: "a.mp3",
          mimeType: "audio/mpeg",
          totalSize: 1024,
        },
        {
          filePath: PATH_B,
          fileName: "b.flac",
          mimeType: "audio/flac",
          totalSize: 2048,
        },
      ],
      "FOLDER-1",
    );
    expect(showErrorToast).not.toHaveBeenCalled();
  });

  it("accepts picked files of any type and falls back to octet-stream for unknown extensions", async () => {
    const zip = "C:\\downloads\\archive.zip";
    const exe = "C:\\downloads\\setup.exe";
    const extensionless = "C:\\downloads\\README";
    const nrg = "C:\\downloads\\disc.nrg";
    statSizes.set(zip, 111);
    statSizes.set(exe, 222);
    statSizes.set(extensionless, 333);
    statSizes.set(nrg, 444);
    vi.mocked(open).mockResolvedValue([zip, exe, extensionless, nrg]);
    render(<UploadButton />);

    fireEvent.click(pickerButton());

    await waitFor(() => {
      expect(enqueueUploads).toHaveBeenCalledTimes(1);
    });
    expect(enqueueUploads).toHaveBeenCalledWith(
      [
        {
          filePath: zip,
          fileName: "archive.zip",
          mimeType: "application/octet-stream",
          totalSize: 111,
        },
        {
          filePath: exe,
          fileName: "setup.exe",
          mimeType: "application/octet-stream",
          totalSize: 222,
        },
        {
          filePath: extensionless,
          fileName: "README",
          mimeType: "application/octet-stream",
          totalSize: 333,
        },
        {
          filePath: nrg,
          fileName: "disc.nrg",
          mimeType: "application/octet-stream",
          totalSize: 444,
        },
      ],
      "FOLDER-1",
    );
    expect(showErrorToast).not.toHaveBeenCalled();
  });

  it("drops a file whose stat failed, still queues the rest and toasts", async () => {
    statSizes.set(PATH_A, null);
    vi.mocked(open).mockResolvedValue([PATH_A, PATH_B]);
    render(<UploadButton />);

    fireEvent.click(pickerButton());

    await waitFor(() => {
      expect(enqueueUploads).toHaveBeenCalledTimes(1);
    });
    const [files] = vi.mocked(enqueueUploads).mock.calls[0] ?? [];
    expect(files).toHaveLength(1);
    expect(files?.[0]?.filePath).toBe(PATH_B);
    expect(showErrorToast).toHaveBeenCalledWith(en.upload.errors.io);
  });

  it("filters an empty file out before it ever reaches the queue", async () => {
    statSizes.set(PATH_A, 0);
    vi.mocked(open).mockResolvedValue([PATH_A]);
    render(<UploadButton />);

    fireEvent.click(pickerButton());

    await waitFor(() => {
      expect(showErrorToast).toHaveBeenCalledWith(en.upload.errors.empty_file);
    });
    expect(enqueueUploads).not.toHaveBeenCalled();
  });

  it("ignores a second click while the native dialog is still open", async () => {
    let resolveOpen: (value: string[] | null) => void = () => {};
    vi.mocked(open).mockImplementation(
      () =>
        new Promise<string[] | null>((resolve) => {
          resolveOpen = resolve;
        }),
    );
    render(<UploadButton />);
    const button = pickerButton();

    fireEvent.click(button);
    fireEvent.click(button);

    await waitFor(() => {
      expect(vi.mocked(open)).toHaveBeenCalledTimes(1);
    });
    expect(button.disabled).toBe(true);

    await act(async () => {
      resolveOpen(null);
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(button.disabled).toBe(false);
    });
  });
});

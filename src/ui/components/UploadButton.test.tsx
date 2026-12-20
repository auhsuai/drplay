// @vitest-environment jsdom
// UploadButton: the split header action next to "New Folder".
//
// Left half = the picker the button always opened (one click, unchanged).
// Right half = a menu with the two real upload actions. The two halves are two
// separate `<button>`s on purpose: a single button branching on the click
// coordinates is neither keyboard-reachable nor two hit targets.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import type { InvokeArgs } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { enqueueUploads } from "../../utils/uploadQueue";
import { requestUploadPanel } from "../../utils/uploadPanelRequest";
import { showErrorToast, showInfoToast } from "../../utils/simpleToast";
import { startFolderUpload } from "../../utils/uploadFolderBatch";
import { UploadButton } from "./UploadButton";
import en from "../../locales/en/translation.json";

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

/** Reads `a.b.c` out of the English catalog and fills `{{placeholders}}`.
 *
 *  Plural-aware on purpose: a key that only exists as `_one`/`_other` (every
 *  `{{count}}` sentence) would otherwise read back as the raw key, and the test
 *  would pin the key instead of the sentence the user sees. */
function translate(key: string, options?: Record<string, unknown>): string {
  const lookup = (path: string): unknown => {
    let acc: unknown = en;
    for (const part of path.split(".")) {
      if (typeof acc !== "object" || acc === null) return undefined;
      acc = (acc as Record<string, unknown>)[part];
    }
    return acc;
  };
  const count = options?.count;
  let value = lookup(key);
  if (typeof value !== "string" && typeof count === "number") {
    value = lookup(`${key}${count === 1 ? "_one" : "_other"}`);
  }
  if (typeof value !== "string") return key;
  return value.replace(/\{\{(\w+)\}\}/g, (_m, name: string) => {
    const option = options?.[name];
    return typeof option === "string" || typeof option === "number"
      ? String(option)
      : "";
  });
}

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: translate }),
}));

const PATH_A = "C:\\music\\a.mp3";
const PATH_B = "C:\\music\\sub\\b.flac";
const FOLDER_PATH = "C:\\music\\Live 2024";

/** Sizes the fs plugin reports per path; a path absent from this map has no
 *  stat answer (missing file). A `null` size means the call rejects. */
let statSizes: Map<string, number | null>;

function counts_set(active: number, failed: number): void {
  counts.activeCount = active;
  counts.failedCount = failed;
}

function pickerButton(): HTMLButtonElement {
  return screen.getByTestId<HTMLButtonElement>("upload-button");
}

function menuTrigger(): HTMLButtonElement {
  return screen.getByTestId<HTMLButtonElement>("upload-menu-trigger");
}

beforeEach(() => {
  counts_set(0, 0);
  statSizes = new Map([
    [PATH_A, 1024],
    [PATH_B, 2048],
  ]);
  vi.mocked(open).mockReset();
  vi.mocked(enqueueUploads).mockClear();
  vi.mocked(requestUploadPanel).mockClear();
  vi.mocked(showErrorToast).mockClear();
  vi.mocked(showInfoToast).mockClear();
  vi.mocked(startFolderUpload).mockReset();
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation((command: string, args?: InvokeArgs) => {
    if (command === "register_upload_path") return Promise.resolve(true);
    if (command === "plugin:fs|stat") {
      const requested = (args as { path?: unknown } | undefined)?.path;
      const path = typeof requested === "string" ? requested : "";
      const size = statSizes.get(path);
      if (size === null || size === undefined) {
        return Promise.reject(new Error("stat failed"));
      }
      return Promise.resolve({ isFile: true, size });
    }
    return Promise.resolve(null);
  });
});

afterEach(() => {
  cleanup();
  vi.mocked(open).mockReset();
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

describe("UploadButton — menu half", () => {
  it("is two separate buttons sharing one pill, each with its own label", () => {
    render(<UploadButton />);

    expect(pickerButton().getAttribute("aria-label")).toBe("Add files");
    expect(menuTrigger().getAttribute("aria-label")).toBe(
      "Open upload options",
    );
    expect(menuTrigger().getAttribute("aria-haspopup")).toBe("menu");
    expect(menuTrigger().getAttribute("aria-expanded")).toBe("false");
    // Different elements: the arrow is NOT a branch inside the picker button.
    expect(pickerButton()).not.toBe(menuTrigger());
  });

  it("opens the menu from the arrow without opening the picker", () => {
    render(<UploadButton />);

    fireEvent.click(menuTrigger());

    expect(screen.getByRole("menu")).toBeTruthy();
    expect(menuTrigger().getAttribute("aria-expanded")).toBe("true");
    expect(vi.mocked(open)).not.toHaveBeenCalled();
  });

  it("lists the two upload actions above the separator, then the status row", () => {
    render(<UploadButton />);
    fireEvent.click(menuTrigger());

    const items = screen.getAllByRole("menuitem");
    expect(items).toHaveLength(3);
    expect(items[0]?.textContent).toContain("Upload files");
    expect(items[1]?.textContent).toContain("Upload folder");
    expect(items[2]?.textContent).toContain("View upload progress");
    expect(screen.getByRole("separator")).toBeTruthy();
  });

  it("opens the picker from the menu item and closes the menu", () => {
    vi.mocked(open).mockResolvedValue(null);
    render(<UploadButton />);
    fireEvent.click(menuTrigger());

    fireEvent.click(screen.getByRole("menuitem", { name: /Upload files/ }));

    expect(vi.mocked(open)).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("asks for the panel from the progress item and closes the menu", () => {
    counts_set(2, 1);
    render(<UploadButton />);
    fireEvent.click(menuTrigger());

    const progress = screen.getByRole("menuitem", {
      name: /View upload progress/,
    });
    // The counts ride along as plain text, so the row is not colour-only.
    expect(progress.textContent).toContain("2 uploading");
    expect(progress.textContent).toContain("1 failed");

    fireEvent.click(progress);

    expect(vi.mocked(requestUploadPanel)).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("closes on Escape and on a click outside", () => {
    render(<UploadButton />);

    fireEvent.click(menuTrigger());
    expect(screen.getByRole("menu")).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();

    fireEvent.click(menuTrigger());
    expect(screen.getByRole("menu")).toBeTruthy();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole("menu")).toBeNull();
  });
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

describe("UploadButton — always-on badge", () => {
  it("renders no badge with an empty queue", () => {
    render(<UploadButton />);

    expect(screen.queryByTestId("upload-badge")).toBeNull();
    expect(pickerButton().getAttribute("aria-label")).toBe("Add files");
  });

  it("shows the number of active jobs and says so in the accessible name", () => {
    counts_set(2, 0);
    render(<UploadButton />);

    const badge = screen.getByTestId("upload-badge");
    expect(badge.textContent).toBe("2");
    expect(badge.getAttribute("aria-hidden")).toBe("true");
    expect(pickerButton().getAttribute("aria-label")).toBe(
      "Upload files — 2 uploading, 0 failed",
    );
  });

  it("counts active and failed together and announces both", () => {
    counts_set(1, 1);
    render(<UploadButton />);

    expect(screen.getByTestId("upload-badge").textContent).toBe("2");
    const label = pickerButton().getAttribute("aria-label") ?? "";
    expect(label).toContain("1 uploading");
    expect(label).toContain("1 failed");
  });

  it("only turns red when failures are all that is left", () => {
    counts_set(0, 1);
    render(<UploadButton />);
    expect(screen.getByTestId("upload-badge").className).toContain(
      "bg-red-600",
    );

    cleanup();
    counts_set(1, 1);
    render(<UploadButton />);
    expect(screen.getByTestId("upload-badge").className).not.toContain(
      "bg-red-600",
    );
  });

  it("updates when the counts change (no byte-level re-render involved)", () => {
    const { rerender } = render(<UploadButton />);
    expect(screen.queryByTestId("upload-badge")).toBeNull();

    counts_set(3, 0);
    rerender(<UploadButton />);

    expect(screen.getByTestId("upload-badge").textContent).toBe("3");
    expect(pickerButton().getAttribute("aria-label")).toContain("3 uploading");
  });
});

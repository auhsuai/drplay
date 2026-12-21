// @vitest-environment jsdom
// UploadDropZone: an OS drag is a Tauri event, not a DOM event, so the only
// way to upload a dropped file is `getCurrentWebview().onDragDropEvent`.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import { enqueueUploads } from "../../utils/uploadQueue";
import { probeUploadPath, toUploadFileInputs } from "../../utils/uploadPicker";
import { showErrorToast, showInfoToast } from "../../utils/simpleToast";
import { startFolderUpload } from "../../utils/uploadFolderBatch";
import { UploadDropZone } from "./UploadDropZone";
import en from "../../locales/en/translation.json";
import type { RootFolder } from "../../utils/rootFolders";
import { input, FOLDER_PATH, FOLDER_OUTCOME, CARD_RECT, mountDropHost, mountDropRegion, dragEvent, flush, mountFolderCard, hitTestReturns, probeWithFolder, setupUploadDropZoneTest, cleanupUploadDropZoneTest } from "./UploadDropZone.testUtils";

let dropHost: HTMLDivElement | null = null;

const tauri = vi.hoisted(() => ({
  /** The listener the component registered; null until its effect ran. */
  handler: null as ((event: { payload: unknown }) => void) | null,
  unlisten: vi.fn(),
  registered: 0,
}));

vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: (handler: (event: { payload: unknown }) => void) => {
      tauri.handler = handler;
      tauri.registered += 1;
      return Promise.resolve(tauri.unlisten);
    },
  }),
}));

const storeState = vi.hoisted(() => ({
  currentFolderId: "FOLDER-1",
  rootFolders: [] as RootFolder[],
  folderHistory: [] as { id: string; name: string }[],
}));

vi.mock("../../store/driveStore", () => ({
  useDriveStore: { getState: () => storeState },
}));

vi.mock("../../utils/uploadPicker", () => ({
  toUploadFileInputs: vi.fn(),
  probeUploadPath: vi.fn(),
}));

vi.mock("../../utils/uploadQueue", () => ({
  enqueueUploads: vi.fn(() => []),
}));

vi.mock("../../utils/uploadFolderBatch", () => ({
  startFolderUpload: vi.fn(),
}));

vi.mock("../../utils/simpleToast", () => ({
  showErrorToast: vi.fn(),
  showSuccessToast: vi.fn(),
  showInfoToast: vi.fn(),
}));

vi.mock("../../utils/errorLog", () => ({ captureError: vi.fn() }));

/** Plural-aware English lookup: several upload sentences exist only as
 *  `_one`/`_other`, and a dumb `t` would return the raw key instead of the
 *  sentence the user reads. */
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

beforeEach(() => {
  dropHost = mountDropHost();
  mountDropRegion(dropHost);
  setupUploadDropZoneTest({ storeState, tauri });
});

afterEach(() => {
  cleanupUploadDropZoneTest();
  dropHost?.remove();
  dropHost = null;
});

describe("UploadDropZone", () => {
  it("enqueues the dropped paths into the folder that is open", async () => {
    render(<UploadDropZone token="T" />);
    await waitFor(() => {
      expect(tauri.handler).not.toBeNull();
    });

    act(() => {
      tauri.handler?.(
        dragEvent("drop", ["C:\\music\\a.mp3", "C:\\music\\b.flac"]),
      );
    });
    await flush();

    expect(toUploadFileInputs).toHaveBeenCalledWith([
      "C:\\music\\a.mp3",
      "C:\\music\\b.flac",
    ]);
    expect(enqueueUploads).toHaveBeenCalledWith(
      [input("C:\\music\\a.mp3"), input("C:\\music\\b.flac")],
      "FOLDER-1",
    );
    // The overlay is gone the moment the drop lands.
    expect(screen.queryByTestId("upload-drop-overlay")).toBeNull();
  });

  it("ignores a dropped file when the open folder is a read-only shared root", async () => {
    storeState.currentFolderId = "SHARED-ROOT";
    storeState.rootFolders = [
      {
        id: "SHARED-ROOT",
        name: "Shared",
        source: "shared",
        capabilities: {
          canDownload: true,
          canEdit: false,
          canAddChildren: false,
          canDelete: false,
        },
      },
    ];
    render(<UploadDropZone token="T" />);
    await waitFor(() => {
      expect(tauri.handler).not.toBeNull();
    });

    act(() => {
      tauri.handler?.(dragEvent("drop", ["C:\\music\\a.mp3", FOLDER_PATH]));
    });
    await flush();

    expect(probeUploadPath).not.toHaveBeenCalled();
    expect(enqueueUploads).not.toHaveBeenCalled();
    expect(startFolderUpload).not.toHaveBeenCalled();
  });

  it("ignores a dropped file when the open folder is a Telegram root", async () => {
    storeState.currentFolderId = "TELEGRAM-ROOT";
    storeState.rootFolders = [
      {
        id: "TELEGRAM-ROOT",
        name: "Channel Music",
        source: "telegram",
        telegramPeerId: "-1001",
      },
    ];
    render(<UploadDropZone token="T" />);
    await waitFor(() => {
      expect(tauri.handler).not.toBeNull();
    });

    act(() => {
      tauri.handler?.(dragEvent("drop", ["C:\\music\\a.mp3"]));
    });
    await flush();

    expect(enqueueUploads).not.toHaveBeenCalled();
    expect(startFolderUpload).not.toHaveBeenCalled();
  });

  it("ignores a drop onto a Telegram root card from another view", async () => {
    if (!dropHost) throw new Error("drop host was not mounted");
    storeState.currentFolderId = "FOLDER-1";
    storeState.rootFolders = [
      { id: "GOOGLE-ROOT", name: "Drive", source: "google" },
      {
        id: "TELEGRAM-ROOT",
        name: "Channel Music",
        source: "telegram",
        telegramPeerId: "-1001",
      },
    ];
    render(<UploadDropZone token="T" />);
    await waitFor(() => {
      expect(tauri.handler).not.toBeNull();
    });
    const { child } = mountFolderCard(dropHost, "TELEGRAM-ROOT", CARD_RECT);
    hitTestReturns(child);

    act(() => {
      tauri.handler?.(
        dragEvent("drop", ["C:\\music\\a.mp3"], { x: 200, y: 160 }),
      );
    });
    await flush();

    expect(enqueueUploads).not.toHaveBeenCalled();
    expect(startFolderUpload).not.toHaveBeenCalled();
  });

  it("ignores a dropped file when a shared root has no capabilities at all", async () => {
    storeState.currentFolderId = "SHARED-ROOT";
    storeState.rootFolders = [
      { id: "SHARED-ROOT", name: "Shared", source: "shared" },
    ];
    render(<UploadDropZone token="T" />);
    await waitFor(() => {
      expect(tauri.handler).not.toBeNull();
    });

    act(() => {
      tauri.handler?.(dragEvent("drop", ["C:\\music\\a.mp3"]));
    });
    await flush();

    expect(enqueueUploads).not.toHaveBeenCalled();
  });

  it("enqueues into a shared root when canAddChildren is explicitly true", async () => {
    storeState.currentFolderId = "SHARED-ROOT";
    storeState.rootFolders = [
      {
        id: "SHARED-ROOT",
        name: "Shared",
        source: "shared",
        capabilities: { canAddChildren: true },
      },
    ];
    render(<UploadDropZone token="T" />);
    await waitFor(() => {
      expect(tauri.handler).not.toBeNull();
    });

    act(() => {
      tauri.handler?.(dragEvent("drop", ["C:\\music\\a.mp3"]));
    });
    await flush();

    expect(enqueueUploads).toHaveBeenCalledWith(
      [input("C:\\music\\a.mp3")],
      "SHARED-ROOT",
    );
  });

  it("uploads into a hovered folder card instead of the open folder", async () => {
    const card = document.createElement("div");
    card.setAttribute("data-folder-id", "FOLDER-9");
    const child = document.createElement("span");
    card.appendChild(child);
    document.body.appendChild(card);
    Object.defineProperty(document, "elementFromPoint", {
      value: () => child,
      configurable: true,
    });

    render(<UploadDropZone token="T" />);
    await waitFor(() => {
      expect(tauri.handler).not.toBeNull();
    });

    act(() => {
      tauri.handler?.(dragEvent("drop", ["C:\\music\\a.mp3"]));
    });
    await flush();

    expect(enqueueUploads).toHaveBeenCalledWith(
      [input("C:\\music\\a.mp3")],
      "FOLDER-9",
    );
    card.remove();
  });

  it("toasts and queues nothing when every dropped path is unusable", async () => {
    vi.mocked(toUploadFileInputs).mockResolvedValue({
      files: [],
      rejection: { code: "io", message: "io: unreadable" },
    });
    render(<UploadDropZone token="T" />);
    await waitFor(() => {
      expect(tauri.handler).not.toBeNull();
    });

    act(() => {
      tauri.handler?.(dragEvent("drop", ["C:\\music\\gone.mp3"]));
    });
    await flush();

    expect(enqueueUploads).not.toHaveBeenCalled();
    expect(showErrorToast).toHaveBeenCalledWith(en.upload.errors.io);
  });

  it("uploads a dropped folder as a folder batch instead of skipping it", async () => {
    probeWithFolder(FOLDER_PATH);
    render(<UploadDropZone token="T" />);
    await waitFor(() => {
      expect(tauri.handler).not.toBeNull();
    });

    act(() => {
      tauri.handler?.(dragEvent("drop", [FOLDER_PATH]));
    });
    await flush();

    expect(startFolderUpload).toHaveBeenCalledWith(FOLDER_PATH, "FOLDER-1");
    // The file path never runs for a directory: the queue is file-only.
    expect(toUploadFileInputs).not.toHaveBeenCalled();
    expect(enqueueUploads).not.toHaveBeenCalled();
    expect(showInfoToast).toHaveBeenCalledWith("Added 2 files from the folder");
  });

  it("accepts dropped files of any type, not only playable media", async () => {
    const paths = [
      "C:\\downloads\\archive.zip",
      "C:\\downloads\\setup.exe",
      "C:\\downloads\\README",
      "C:\\downloads\\disc.nrg",
    ];
    const arbitraryInput = (filePath: string) => ({
      filePath,
      fileName: filePath.split("\\").pop() ?? filePath,
      mimeType: "application/octet-stream",
      totalSize: 1024,
    });
    vi.mocked(toUploadFileInputs).mockImplementation((picked) =>
      Promise.resolve({ files: picked.map(arbitraryInput), rejection: null }),
    );
    render(<UploadDropZone token="T" />);
    await waitFor(() => {
      expect(tauri.handler).not.toBeNull();
    });

    act(() => {
      tauri.handler?.(dragEvent("drop", paths));
    });
    await flush();

    expect(toUploadFileInputs).toHaveBeenCalledWith(paths);
    expect(enqueueUploads).toHaveBeenCalledWith(
      paths.map(arbitraryInput),
      "FOLDER-1",
    );
    expect(showErrorToast).not.toHaveBeenCalled();
  });

  it("still sends a dropped file down the file path, with no folder work", async () => {
    render(<UploadDropZone token="T" />);
    await waitFor(() => {
      expect(tauri.handler).not.toBeNull();
    });

    act(() => {
      tauri.handler?.(dragEvent("drop", ["C:\\music\\a.mp3"]));
    });
    await flush();

    expect(startFolderUpload).not.toHaveBeenCalled();
    expect(enqueueUploads).toHaveBeenCalledWith(
      [input("C:\\music\\a.mp3")],
      "FOLDER-1",
    );
  });

  it("handles a mixed drop: file and folder in one gesture", async () => {
    probeWithFolder(FOLDER_PATH);
    render(<UploadDropZone token="T" />);
    await waitFor(() => {
      expect(tauri.handler).not.toBeNull();
    });

    act(() => {
      tauri.handler?.(dragEvent("drop", ["C:\\music\\a.mp3", FOLDER_PATH]));
    });
    await flush();

    // The file goes through the existing probe/gate path...
    expect(toUploadFileInputs).toHaveBeenCalledWith(["C:\\music\\a.mp3"]);
    expect(enqueueUploads).toHaveBeenCalledWith(
      [input("C:\\music\\a.mp3")],
      "FOLDER-1",
    );
    // ...and the folder is its own batch, into the same target.
    expect(startFolderUpload).toHaveBeenCalledWith(FOLDER_PATH, "FOLDER-1");
  });

  it("keeps the rest of a mixed drop when one folder fails", async () => {
    const failingFolder = "C:\\music\\Broken";
    vi.mocked(probeUploadPath).mockImplementation((path: string) =>
      Promise.resolve(
        path === FOLDER_PATH || path === failingFolder
          ? { kind: "not-a-file" }
          : { kind: "file", size: 1024 },
      ),
    );
    vi.mocked(startFolderUpload).mockImplementation((path: string) =>
      path === failingFolder
        ? Promise.reject(
            Object.assign(new Error("scan"), { code: "folder_scan_failed" }),
          )
        : Promise.resolve(FOLDER_OUTCOME),
    );
    render(<UploadDropZone token="T" />);
    await waitFor(() => {
      expect(tauri.handler).not.toBeNull();
    });

    act(() => {
      tauri.handler?.(
        dragEvent("drop", [failingFolder, "C:\\music\\a.mp3", FOLDER_PATH]),
      );
    });
    await flush();

    // Every path was attempted: the failure of one folder does not swallow the
    // file, nor the folder after it.
    expect(startFolderUpload).toHaveBeenCalledTimes(2);
    expect(enqueueUploads).toHaveBeenCalledTimes(1);
    expect(showErrorToast).toHaveBeenCalledWith(en.upload.folder_scan_failed);
    expect(showInfoToast).toHaveBeenCalledWith("Added 2 files from the folder");
  });
});

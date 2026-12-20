// @vitest-environment jsdom
// UploadDropZone: an OS drag is a Tauri event, not a DOM event, so the only
// way to upload a dropped file is `getCurrentWebview().onDragDropEvent`.
// The overlay is a CSS box portalled into the non-scrolling `[data-drop-host]`
// frame - no geometry is measured, so nothing can drift while the list scrolls -
// and it is pointer-events-none: it must never eat a click or a drop.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { enqueueUploads } from "../../utils/uploadQueue";
import { probeUploadPath, toUploadFileInputs } from "../../utils/uploadPicker";
import { showErrorToast, showInfoToast } from "../../utils/simpleToast";
import { startFolderUpload } from "../../utils/uploadFolderBatch";
import { UploadDropZone } from "./UploadDropZone";
import en from "../../locales/en/translation.json";
import type { RootFolder } from "../../utils/rootFolders";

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

const input = (filePath: string) => ({
  filePath,
  fileName: filePath.split("\\").pop() ?? filePath,
  mimeType: "audio/mpeg",
  totalSize: 1024,
});

const FOLDER_PATH = "C:\\music\\Live 2024";
const FOLDER_OUTCOME = {
  enqueued: 2,
  skippedFiles: 0,
  skippedEntries: 0,
  truncated: false,
  createdFolders: 0,
};

/** The header block's height in the flow: the region's `offsetTop`. */
const REGION_OFFSET_TOP = 40;

/** `MainContent`'s non-scrolling frame: in the app it carries `[data-drop-host]`
 *  and its edges are the sidebar, the window and the player bar. The outline is
 *  portalled into it, so those three edges come from CSS and cannot move. */
function mountDropHost(): HTMLDivElement {
  const host = document.createElement("div");
  host.setAttribute("data-drop-host", "");
  host.style.position = "relative";
  document.body.appendChild(host);
  return host;
}

/** The `[data-drop-region]` list container inside that frame. Its `offsetTop` is
 *  the header band's height - a flow offset, unchanged by scrolling. jsdom has no
 *  layout engine, so the number is defined here (it reports 0 otherwise). */
function mountDropRegion(
  host: HTMLElement,
  offsetTop = REGION_OFFSET_TOP,
): HTMLDivElement {
  const region = document.createElement("div");
  region.setAttribute("data-drop-region", "");
  Object.defineProperty(region, "offsetTop", {
    value: offsetTop,
    configurable: true,
  });
  host.appendChild(region);
  return region;
}

function dragEvent(
  type: "enter" | "over" | "leave" | "drop",
  paths: string[] = [],
  position: { x: number; y: number } = { x: 40, y: 40 },
): { payload: unknown } {
  return { payload: { type, position, paths } };
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}

// ---------------------------------------------------------------------------
// Animation frames are held open instead of raced: the component is supposed
// to coalesce several `over` events into ONE probe per frame, and that is only
// observable while a frame is still pending.
// ---------------------------------------------------------------------------

/** Frames the component has asked for but that have not been flushed yet. */
let pendingFrames: { id: number; callback: FrameRequestCallback }[] = [];
let nextFrameId = 1;

function stubAnimationFrames(): void {
  pendingFrames = [];
  nextFrameId = 1;
  vi.stubGlobal(
    "requestAnimationFrame",
    (callback: FrameRequestCallback): number => {
      const id = nextFrameId;
      nextFrameId += 1;
      pendingFrames.push({ id, callback });
      return id;
    },
  );
  vi.stubGlobal("cancelAnimationFrame", (id: number): void => {
    pendingFrames = pendingFrames.filter((frame) => frame.id !== id);
  });
}

/** How many frames are queued: 0 means the last probe was settled or cancelled. */
function frameCount(): number {
  return pendingFrames.length;
}

/** Runs the queued frame(s) like a browser frame callback would. */
function flushFrame(): void {
  act(() => {
    const frames = pendingFrames;
    pendingFrames = [];
    for (const frame of frames) frame.callback(0);
  });
}

/** Where `[data-drop-host]` sits on screen, in CSS px. */
const HOST_RECT = new DOMRect(100, 50, 800, 600);
/** Where the hovered folder card sits inside that frame. */
const CARD_RECT = new DOMRect(140, 130, 700, 64);

/** A folder card as SongCard renders it: `data-folder-id` on the outer div and
 *  a descendant the hit test can land on. Its rect is stubbed per test. */
function mountFolderCard(
  host: HTMLElement,
  folderId: string,
  rect: DOMRect,
): { card: HTMLDivElement; child: HTMLSpanElement } {
  const card = document.createElement("div");
  card.setAttribute("data-folder-id", folderId);
  const child = document.createElement("span");
  card.appendChild(child);
  host.appendChild(card);
  vi.spyOn(card, "getBoundingClientRect").mockReturnValue(rect);
  return { card, child };
}

/** Aims the jsdom hit test at `element`; null models the gap between cards. */
function hitTestReturns(element: Element | null): void {
  Object.defineProperty(document, "elementFromPoint", {
    value: () => element,
    configurable: true,
    writable: true,
  });
}

/** The frame + region mounted for the current test (null when a test removed one). */
let dropHost: HTMLDivElement | null = null;
let dropRegion: HTMLDivElement | null = null;

beforeEach(() => {
  storeState.currentFolderId = "FOLDER-1";
  storeState.rootFolders = [];
  storeState.folderHistory = [];
  tauri.handler = null;
  tauri.registered = 0;
  tauri.unlisten.mockClear();
  // Every test starts on a folder view: the frame and its list exist, so drops
  // have a target. Tests that model Home / Liked / Settings remove them.
  dropHost = mountDropHost();
  dropRegion = mountDropRegion(dropHost);
  // jsdom has no hit test; the default is "no folder card under the cursor", so
  // every drop lands in the open folder unless a test aims at a card explicitly.
  // Defined per test on purpose: the hovered-card test replaces it, and a value
  // left behind would make the NEXT test resolve a detached card.
  Object.defineProperty(document, "elementFromPoint", {
    value: () => null,
    configurable: true,
    writable: true,
  });
  stubAnimationFrames();
  vi.mocked(enqueueUploads).mockClear();
  vi.mocked(enqueueUploads).mockReturnValue([]);
  vi.mocked(showErrorToast).mockClear();
  vi.mocked(showInfoToast).mockClear();
  vi.mocked(startFolderUpload).mockReset();
  vi.mocked(startFolderUpload).mockResolvedValue(FOLDER_OUTCOME);
  vi.mocked(toUploadFileInputs).mockReset();
  vi.mocked(toUploadFileInputs).mockImplementation((paths) =>
    Promise.resolve({ files: paths.map(input), rejection: null }),
  );
  // Drop one path: it is a file unless a test says otherwise.
  vi.mocked(probeUploadPath).mockReset();
  vi.mocked(probeUploadPath).mockResolvedValue({ kind: "file", size: 1024 });
});

/** Classifies a path as a directory when it is the folder constant. */
function probeWithFolder(folderPath: string): void {
  vi.mocked(probeUploadPath).mockImplementation((path: string) =>
    Promise.resolve(
      path === folderPath
        ? { kind: "not-a-file" }
        : { kind: "file", size: 1024 },
    ),
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  dropHost?.remove();
  dropHost = null;
  dropRegion = null;
});

describe("UploadDropZone", () => {
  it("shows the overlay while a drag is over the file list and hides it on leave", async () => {
    render(<UploadDropZone token="T" />);
    await waitFor(() => {
      expect(tauri.handler).not.toBeNull();
    });

    expect(screen.queryByTestId("upload-drop-overlay")).toBeNull();

    act(() => {
      tauri.handler?.(dragEvent("enter"));
    });
    const overlay = screen.getByTestId("upload-drop-overlay");
    expect(overlay.className).toContain("pointer-events-none");

    act(() => {
      tauri.handler?.(dragEvent("leave"));
    });
    expect(screen.queryByTestId("upload-drop-overlay")).toBeNull();
  });

  it("draws the outline as a CSS overlay inside the non-scrolling frame", async () => {
    if (!dropHost) throw new Error("drop host was not mounted");

    render(<UploadDropZone token="T" />);
    await waitFor(() => {
      expect(tauri.handler).not.toBeNull();
    });

    act(() => {
      tauri.handler?.(dragEvent("enter"));
    });

    const overlay = screen.getByTestId("upload-drop-overlay");
    // Portalled INTO the frame that never scrolls. Left/right/bottom are CSS
    // edges of that frame; only `top` is a number, so scrolling the list cannot
    // move any edge.
    expect(dropHost.contains(overlay)).toBe(true);
    expect(overlay.className).not.toContain("inset-0");
    expect(overlay.className).toContain("absolute");
    expect(overlay.className).toContain("bottom-0");
    expect(overlay.className).toContain("left-0");
    expect(overlay.className).toContain("right-0");
    expect(overlay.className).toContain("pointer-events-none");
    // Same corner radius as the list rows it surrounds.
    expect(overlay.className).toContain("rounded-xl");
    expect(overlay.className).toContain("border-dashed");
    expect(overlay.getAttribute("aria-hidden")).toBe("true");
    // Border-only feedback: the old central hint box (icon + drop hint) is gone,
    // so the box has no children and no text in either mode.
    expect(overlay.textContent).toBe("");
    expect(overlay.children.length).toBe(0);
    expect(overlay.style.left).toBe("");
    expect(overlay.style.width).toBe("");
    expect(overlay.style.height).toBe("");
  });

  it("starts at the bottom of the header block, not at the top of the content", async () => {
    if (!dropHost) throw new Error("drop host was not mounted");
    dropRegion?.remove();
    dropRegion = mountDropRegion(dropHost, 96);

    render(<UploadDropZone token="T" />);
    await waitFor(() => {
      expect(tauri.handler).not.toBeNull();
    });

    act(() => {
      tauri.handler?.(dragEvent("enter"));
    });

    // The list's in-flow offsetTop IS the header block's height.
    expect(screen.getByTestId("upload-drop-overlay").style.top).toBe("96px");
  });

  it("never reads the region's on-screen rect, so scrolling cannot move it", async () => {
    if (!dropRegion) throw new Error("drop region was not mounted");
    const rectSpy = vi
      .spyOn(dropRegion, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(0, -1200, 800, 3000));

    render(<UploadDropZone token="T" />);
    await waitFor(() => {
      expect(tauri.handler).not.toBeNull();
    });

    act(() => {
      tauri.handler?.(dragEvent("enter"));
      tauri.handler?.(dragEvent("over"));
    });

    expect(screen.getByTestId("upload-drop-overlay").style.top).toBe("40px");
    // The drifting edge was caused by this rect (`top` already minus scrollTop).
    expect(rectSpy).not.toHaveBeenCalled();
  });

  it("draws nothing when the frame has no list inside it", async () => {
    dropRegion?.remove();
    dropRegion = null;

    render(<UploadDropZone token="T" />);
    await waitFor(() => {
      expect(tauri.handler).not.toBeNull();
    });

    act(() => {
      tauri.handler?.(dragEvent("enter"));
      tauri.handler?.(dragEvent("over"));
    });

    // No header band to start below and no list to drop on: no target at all.
    expect(screen.queryByTestId("upload-drop-overlay")).toBeNull();
  });

  it("ignores a drop when the frame has no list inside it", async () => {
    dropRegion?.remove();
    dropRegion = null;

    render(<UploadDropZone token="T" />);
    await waitFor(() => {
      expect(tauri.handler).not.toBeNull();
    });

    act(() => {
      tauri.handler?.(dragEvent("drop", ["C:\\music\\a.mp3"]));
    });
    await flush();

    expect(probeUploadPath).not.toHaveBeenCalled();
    expect(enqueueUploads).not.toHaveBeenCalled();
  });

  it("draws nothing when the view has no drop host (Home / Liked / Settings)", async () => {
    dropHost?.remove();
    dropHost = null;

    render(<UploadDropZone token="T" />);
    await waitFor(() => {
      expect(tauri.handler).not.toBeNull();
    });

    act(() => {
      tauri.handler?.(dragEvent("enter"));
      tauri.handler?.(dragEvent("over"));
    });

    // No target on screen: no dashed border over a content area that has no list.
    expect(screen.queryByTestId("upload-drop-overlay")).toBeNull();
  });

  it("ignores a drop when the view has no drop host", async () => {
    dropHost?.remove();
    dropHost = null;

    render(<UploadDropZone token="T" />);
    await waitFor(() => {
      expect(tauri.handler).not.toBeNull();
    });

    act(() => {
      tauri.handler?.(dragEvent("drop", ["C:\\music\\a.mp3", FOLDER_PATH]));
    });
    await flush();

    // No visible destination: nothing is probed, queued or scanned.
    expect(probeUploadPath).not.toHaveBeenCalled();
    expect(toUploadFileInputs).not.toHaveBeenCalled();
    expect(enqueueUploads).not.toHaveBeenCalled();
    expect(startFolderUpload).not.toHaveBeenCalled();
  });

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

  it("releases the Tauri listener on unmount", async () => {
    const view = render(<UploadDropZone token="T" />);
    await waitFor(() => {
      expect(tauri.handler).not.toBeNull();
    });

    view.unmount();

    expect(tauri.unlisten).toHaveBeenCalledTimes(1);
  });

  it("registers no listener while signed out", async () => {
    render(<UploadDropZone token={null} />);
    await flush();
    expect(tauri.registered).toBe(0);
    expect(tauri.handler).toBeNull();
  });
});

describe("UploadDropZone folder-card hover", () => {
  /** Renders the component and aims the next frames at `element`. */
  async function mountWithHitTest(element: Element | null): Promise<void> {
    hitTestReturns(element);
    render(<UploadDropZone token="T" />);
    await waitFor(() => {
      expect(tauri.handler).not.toBeNull();
    });
  }

  it("draws the border exactly around the hovered folder card", async () => {
    if (!dropHost) throw new Error("drop host was not mounted");
    vi.spyOn(dropHost, "getBoundingClientRect").mockReturnValue(HOST_RECT);
    const { child } = mountFolderCard(dropHost, "FOLDER-9", CARD_RECT);
    await mountWithHitTest(child);

    act(() => {
      tauri.handler?.(dragEvent("enter"));
      tauri.handler?.(dragEvent("over", [], { x: 200, y: 160 }));
    });
    flushFrame();

    const outline = screen.getByTestId("upload-drop-folder-outline");
    // Card rect translated into the host's box: 140-100 and 130-50.
    expect(outline.style.left).toBe("40px");
    expect(outline.style.top).toBe("80px");
    expect(outline.style.width).toBe("700px");
    expect(outline.style.height).toBe("64px");
    expect(outline.className).toContain("pointer-events-none");
    expect(outline.className).toContain("absolute");
    expect(outline.getAttribute("aria-hidden")).toBe("true");
    // Border only: no hint box, icon or text inside it.
    expect(outline.textContent).toBe("");
    expect(outline.children.length).toBe(0);
    // It replaces the full-area border while a card is hovered.
    expect(screen.queryByTestId("upload-drop-overlay")).toBeNull();
    // Same portal target as the full-area border.
    expect(dropHost.contains(outline)).toBe(true);
  });

  it("falls back to the whole drop area once the cursor leaves the card", async () => {
    if (!dropHost) throw new Error("drop host was not mounted");
    vi.spyOn(dropHost, "getBoundingClientRect").mockReturnValue(HOST_RECT);
    const { child } = mountFolderCard(dropHost, "FOLDER-9", CARD_RECT);
    await mountWithHitTest(child);

    act(() => {
      tauri.handler?.(dragEvent("enter"));
      tauri.handler?.(dragEvent("over", [], { x: 200, y: 160 }));
    });
    flushFrame();
    expect(screen.getByTestId("upload-drop-folder-outline")).toBeTruthy();

    // The cursor is now in the gap between two cards.
    hitTestReturns(null);
    act(() => {
      tauri.handler?.(dragEvent("over", [], { x: 400, y: 400 }));
    });
    flushFrame();

    expect(screen.queryByTestId("upload-drop-folder-outline")).toBeNull();
    const overlay = screen.getByTestId("upload-drop-overlay");
    expect(overlay.style.top).toBe("40px");
    // The full-area border is border-only too.
    expect(overlay.textContent).toBe("");
    expect(overlay.children.length).toBe(0);
  });

  it("clears the card border when the drop lands", async () => {
    if (!dropHost) throw new Error("drop host was not mounted");
    vi.spyOn(dropHost, "getBoundingClientRect").mockReturnValue(HOST_RECT);
    const { child } = mountFolderCard(dropHost, "FOLDER-9", CARD_RECT);
    await mountWithHitTest(child);

    act(() => {
      tauri.handler?.(dragEvent("enter"));
      tauri.handler?.(dragEvent("over", [], { x: 200, y: 160 }));
    });
    flushFrame();
    expect(screen.getByTestId("upload-drop-folder-outline")).toBeTruthy();

    act(() => {
      tauri.handler?.(dragEvent("drop"));
    });
    await flush();

    expect(screen.queryByTestId("upload-drop-folder-outline")).toBeNull();
    // A drop ends the drag: nothing is left to draw and no frame is pending.
    expect(screen.queryByTestId("upload-drop-overlay")).toBeNull();
    expect(frameCount()).toBe(0);
  });

  it("clears the card border when the drag leaves the window", async () => {
    if (!dropHost) throw new Error("drop host was not mounted");
    vi.spyOn(dropHost, "getBoundingClientRect").mockReturnValue(HOST_RECT);
    const { child } = mountFolderCard(dropHost, "FOLDER-9", CARD_RECT);
    await mountWithHitTest(child);

    act(() => {
      tauri.handler?.(dragEvent("enter"));
      tauri.handler?.(dragEvent("over", [], { x: 200, y: 160 }));
    });
    flushFrame();
    expect(screen.getByTestId("upload-drop-folder-outline")).toBeTruthy();

    act(() => {
      tauri.handler?.(dragEvent("leave"));
    });

    expect(screen.queryByTestId("upload-drop-folder-outline")).toBeNull();
    expect(screen.queryByTestId("upload-drop-overlay")).toBeNull();
    expect(frameCount()).toBe(0);
  });

  it("probes and measures once for several over events in one frame", async () => {
    if (!dropHost) throw new Error("drop host was not mounted");
    const hostRectSpy = vi
      .spyOn(dropHost, "getBoundingClientRect")
      .mockReturnValue(HOST_RECT);
    const { card, child } = mountFolderCard(dropHost, "FOLDER-9", CARD_RECT);
    const cardRectSpy = vi.spyOn(card, "getBoundingClientRect");
    await mountWithHitTest(child);

    act(() => {
      tauri.handler?.(dragEvent("enter"));
      tauri.handler?.(dragEvent("over", [], { x: 200, y: 160 }));
      tauri.handler?.(dragEvent("over", [], { x: 210, y: 170 }));
      tauri.handler?.(dragEvent("over", [], { x: 220, y: 180 }));
    });

    // Nothing is measured while the frame is still open: only the last pointer
    // survives, so a fast drag cannot trigger one measurement per pixel.
    expect(frameCount()).toBe(1);
    expect(cardRectSpy).not.toHaveBeenCalled();
    expect(hostRectSpy).not.toHaveBeenCalled();

    flushFrame();

    expect(cardRectSpy).toHaveBeenCalledTimes(1);
    expect(hostRectSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("upload-drop-folder-outline").style.top).toBe(
      "80px",
    );
  });

  it("keeps the settled border for an unchanged hover", async () => {
    if (!dropHost) throw new Error("drop host was not mounted");
    vi.spyOn(dropHost, "getBoundingClientRect").mockReturnValue(HOST_RECT);
    const { card, child } = mountFolderCard(dropHost, "FOLDER-9", CARD_RECT);
    const cardRectSpy = vi.spyOn(card, "getBoundingClientRect");
    await mountWithHitTest(child);

    act(() => {
      tauri.handler?.(dragEvent("enter"));
      tauri.handler?.(dragEvent("over", [], { x: 200, y: 160 }));
    });
    flushFrame();

    const settled = screen.getByTestId("upload-drop-folder-outline");
    const measuredBefore = cardRectSpy.mock.calls.length;

    act(() => {
      tauri.handler?.(dragEvent("over", [], { x: 205, y: 165 }));
    });
    flushFrame();

    // The rect is re-read (a scroll between two events must be visible)...
    expect(cardRectSpy.mock.calls.length).toBe(measuredBefore + 1);
    // ...but identical numbers keep the previous state object, so the node the
    // user sees is the same one: no re-render per pixel.
    expect(screen.getByTestId("upload-drop-folder-outline")).toBe(settled);
  });

  it("re-measures the card so a scrolled list gets the corrected box", async () => {
    if (!dropHost) throw new Error("drop host was not mounted");
    vi.spyOn(dropHost, "getBoundingClientRect").mockReturnValue(HOST_RECT);
    const { card, child } = mountFolderCard(dropHost, "FOLDER-9", CARD_RECT);
    const cardRectSpy = vi.spyOn(card, "getBoundingClientRect");
    await mountWithHitTest(child);

    act(() => {
      tauri.handler?.(dragEvent("enter"));
      tauri.handler?.(dragEvent("over", [], { x: 200, y: 160 }));
    });
    flushFrame();
    expect(screen.getByTestId("upload-drop-folder-outline").style.top).toBe(
      "80px",
    );

    // The list scrolled by 40px under a still cursor: the card's live rect moved.
    cardRectSpy.mockReturnValue(new DOMRect(140, 90, 700, 64));
    act(() => {
      tauri.handler?.(dragEvent("over", [], { x: 200, y: 160 }));
    });
    flushFrame();

    expect(screen.getByTestId("upload-drop-folder-outline").style.top).toBe(
      "40px",
    );
  });
});

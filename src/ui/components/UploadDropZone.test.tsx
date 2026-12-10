// @vitest-environment jsdom
// UploadDropZone: an OS drag is a Tauri event, not a DOM event, so the only
// way to upload a dropped file is `getCurrentWebview().onDragDropEvent`.
// The overlay is pointer-events-none: it must never eat a click or a drop.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { enqueueUploads } from "../../utils/uploadQueue";
import { probeUploadPath, toUploadFileInputs } from "../../utils/uploadPicker";
import { showErrorToast, showInfoToast } from "../../utils/simpleToast";
import { startFolderUpload } from "../../utils/uploadFolderBatch";
import { UploadDropZone } from "./UploadDropZone";
import en from "../../locales/en/translation.json";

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

vi.mock("../../store/driveStore", () => ({
  useDriveStore: { getState: () => ({ currentFolderId: "FOLDER-1" }) },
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

/** The file-list container `MainContent` marks as the drop region. Its rect is
 *  what the overlay must copy, and jsdom reports all zeros unless a test says
 *  otherwise — so it is overridden here with numbers an assertion can name. */
const REGION_RECT = { top: 40, left: 12, width: 800, height: 560 };

interface RectLike {
  top: number;
  left: number;
  width: number;
  height: number;
}

function setRegionRect(region: HTMLElement, rect: RectLike): void {
  region.getBoundingClientRect = () => ({
    ...rect,
    x: rect.left,
    y: rect.top,
    right: rect.left + rect.width,
    bottom: rect.top + rect.height,
    toJSON: () => ({}),
  });
}

function mountDropRegion(rect: RectLike = REGION_RECT): HTMLDivElement {
  const region = document.createElement("div");
  region.setAttribute("data-drop-region", "");
  setRegionRect(region, rect);
  document.body.appendChild(region);
  return region;
}

/** The `overflow-y-auto` <main> the real list lives in. */
function mountScrollport(rect: RectLike): HTMLDivElement {
  const scrollport = document.createElement("div");
  scrollport.style.overflowY = "auto";
  setRegionRect(scrollport, rect);
  document.body.appendChild(scrollport);
  scrollports.push(scrollport);
  return scrollport;
}

/** Moves the current region inside a scrollport (the My Drive / list case). */
function moveRegionInto(
  scrollport: HTMLElement,
  rect: RectLike,
): HTMLDivElement {
  if (!dropRegion) throw new Error("drop region was not mounted");
  setRegionRect(dropRegion, rect);
  scrollport.appendChild(dropRegion);
  return dropRegion;
}

function dragEvent(
  type: "enter" | "over" | "leave" | "drop",
  paths: string[] = [],
): { payload: unknown } {
  return { payload: { type, position: { x: 40, y: 40 }, paths } };
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}

/** The region mounted for the current test (null when the test removed it). */
let dropRegion: HTMLDivElement | null = null;

/** Scrollports created by `mountScrollport`, torn down after each test. */
const scrollports: HTMLDivElement[] = [];

beforeEach(() => {
  tauri.handler = null;
  tauri.registered = 0;
  tauri.unlisten.mockClear();
  // Every test starts on a folder view: the list exists, so drops have a target.
  // Tests that model Home / Liked / Settings remove it.
  dropRegion = mountDropRegion();
  // jsdom has no hit test; the default is "no folder card under the cursor", so
  // every drop lands in the open folder unless a test aims at a card explicitly.
  // Defined per test on purpose: the hovered-card test replaces it, and a value
  // left behind would make the NEXT test resolve a detached card.
  Object.defineProperty(document, "elementFromPoint", {
    value: () => null,
    configurable: true,
    writable: true,
  });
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
  dropRegion?.remove();
  dropRegion = null;
  for (const scrollport of scrollports) scrollport.remove();
  scrollports.length = 0;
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

  it("draws the overlay over the file list only, with the region's box", async () => {
    render(<UploadDropZone token="T" />);
    await waitFor(() => {
      expect(tauri.handler).not.toBeNull();
    });

    act(() => {
      tauri.handler?.(dragEvent("enter"));
    });

    const overlay = screen.getByTestId("upload-drop-overlay");
    // The dashed border hugs the list, not the window: inline box, no `inset-0`.
    expect(overlay.style.top).toBe("40px");
    expect(overlay.style.left).toBe("12px");
    expect(overlay.style.width).toBe("800px");
    expect(overlay.style.height).toBe("560px");
    expect(overlay.className).not.toContain("inset-0");
    // Same corner radius as the list rows it surrounds.
    expect(overlay.className).toContain("rounded-xl");
    expect(overlay.className).toContain("pointer-events-none");
  });

  it("follows the region while the drag is over it (over re-measures, throttled)", async () => {
    let clock = 1_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock);

    render(<UploadDropZone token="T" />);
    await waitFor(() => {
      expect(tauri.handler).not.toBeNull();
    });

    act(() => {
      tauri.handler?.(dragEvent("enter"));
    });
    expect(screen.getByTestId("upload-drop-overlay").style.top).toBe("40px");

    // The list scrolls/moves under the cursor.
    if (!dropRegion) throw new Error("drop region was not mounted");
    setRegionRect(dropRegion, { ...REGION_RECT, top: 200 });

    // Still inside the throttle window: one measure, no layout per pointer move.
    clock += 50;
    act(() => {
      tauri.handler?.(dragEvent("over"));
    });
    expect(screen.getByTestId("upload-drop-overlay").style.top).toBe("40px");

    // Past the window: the overlay catches up.
    clock += 100;
    act(() => {
      tauri.handler?.(dragEvent("over"));
    });
    expect(screen.getByTestId("upload-drop-overlay").style.top).toBe("200px");

    // A burst of `over` events is harmless.
    act(() => {
      tauri.handler?.(dragEvent("over"));
      tauri.handler?.(dragEvent("over"));
    });
    expect(screen.getByTestId("upload-drop-overlay").style.top).toBe("200px");

    nowSpy.mockRestore();
  });

  it("re-measures the region when the window is resized mid-drag", async () => {
    render(<UploadDropZone token="T" />);
    await waitFor(() => {
      expect(tauri.handler).not.toBeNull();
    });

    act(() => {
      tauri.handler?.(dragEvent("enter"));
    });
    if (!dropRegion) throw new Error("drop region was not mounted");
    setRegionRect(dropRegion, { ...REGION_RECT, top: 300, height: 400 });

    act(() => {
      window.dispatchEvent(new Event("resize"));
    });

    const overlay = screen.getByTestId("upload-drop-overlay");
    expect(overlay.style.top).toBe("300px");
    expect(overlay.style.height).toBe("400px");
  });

  it("clips the overlay to the part of the list that is on screen", async () => {
    const scrollport = mountScrollport({
      top: 0,
      left: 0,
      width: 1000,
      height: 600,
    });
    moveRegionInto(scrollport, { top: 40, left: 12, width: 800, height: 3000 });

    render(<UploadDropZone token="T" />);
    await waitFor(() => {
      expect(tauri.handler).not.toBeNull();
    });

    act(() => {
      tauri.handler?.(dragEvent("enter"));
    });

    // The list is as tall as the whole folder; the border must stop at the
    // scrollport's lower edge instead of running off the screen.
    const overlay = screen.getByTestId("upload-drop-overlay");
    expect(overlay.style.top).toBe("40px");
    expect(overlay.style.height).toBe("560px");
  });

  it("keeps the box steady when the list scrolls under a hovering drag", async () => {
    let clock = 1_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock);

    const scrollport = mountScrollport({
      top: 0,
      left: 0,
      width: 1000,
      height: 600,
    });
    const region = moveRegionInto(scrollport, {
      top: 0,
      left: 12,
      width: 800,
      height: 3000,
    });

    render(<UploadDropZone token="T" />);
    await waitFor(() => {
      expect(tauri.handler).not.toBeNull();
    });

    act(() => {
      tauri.handler?.(dragEvent("enter"));
    });
    const before = screen.getByTestId("upload-drop-overlay");
    const box = {
      top: before.style.top,
      left: before.style.left,
      width: before.style.width,
      height: before.style.height,
    };
    expect(box.top).toBe("0px");
    expect(box.height).toBe("600px");

    // The user scrolls: the region's own rect now starts 1200px above the
    // viewport, while the visible part of the list has not moved at all.
    setRegionRect(region, { top: -1200, left: 12, width: 800, height: 3000 });
    clock += 500;
    act(() => {
      tauri.handler?.(dragEvent("over"));
    });

    const after = screen.getByTestId("upload-drop-overlay");
    expect({
      top: after.style.top,
      left: after.style.left,
      width: after.style.width,
      height: after.style.height,
    }).toEqual(box);

    nowSpy.mockRestore();
  });

  it("draws nothing when the view has no drop region (Home / Liked / Settings)", async () => {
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

    // No target on screen: no dashed border around a list that is not there.
    expect(screen.queryByTestId("upload-drop-overlay")).toBeNull();
  });

  it("ignores a drop when the view has no drop region", async () => {
    dropRegion?.remove();
    dropRegion = null;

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

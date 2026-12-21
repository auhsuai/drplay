import { act, cleanup } from "@testing-library/react";
import { vi } from "vitest";
import { enqueueUploads } from "../../utils/uploadQueue";
import { probeUploadPath, toUploadFileInputs } from "../../utils/uploadPicker";
import { showErrorToast, showInfoToast } from "../../utils/simpleToast";
import { startFolderUpload } from "../../utils/uploadFolderBatch";

export const input = (filePath: string) => ({
  filePath,
  fileName: filePath.split("\\").pop() ?? filePath,
  mimeType: "audio/mpeg",
  totalSize: 1024,
});

export const FOLDER_PATH = "C:\\music\\Live 2024";
export const FOLDER_OUTCOME = {
  enqueued: 2,
  skippedFiles: 0,
  skippedEntries: 0,
  truncated: false,
  createdFolders: 0,
};

/** The header block's height in the flow: the region's `offsetTop`. */
export const REGION_OFFSET_TOP = 40;

/** `MainContent`'s non-scrolling frame: in the app it carries `[data-drop-host]`
 *  and its edges are the sidebar, the window and the player bar. The outline is
 *  portalled into it, so those three edges come from CSS and cannot move. */
export function mountDropHost(): HTMLDivElement {
  const host = document.createElement("div");
  host.setAttribute("data-drop-host", "");
  host.style.position = "relative";
  document.body.appendChild(host);
  return host;
}

/** The `[data-drop-region]` list container inside that frame. Its `offsetTop` is
 *  the header band's height - a flow offset, unchanged by scrolling. jsdom has no
 *  layout engine, so the number is defined here (it reports 0 otherwise). */
export function mountDropRegion(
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

export function dragEvent(
  type: "enter" | "over" | "leave" | "drop",
  paths: string[] = [],
  position: { x: number; y: number } = { x: 40, y: 40 },
): { payload: unknown } {
  return { payload: { type, position, paths } };
}

export async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}


/** Frames the component has asked for but that have not been flushed yet. */
export let pendingFrames: { id: number; callback: FrameRequestCallback }[] = [];
export let nextFrameId = 1;

export function stubAnimationFrames(): void {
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
export function frameCount(): number {
  return pendingFrames.length;
}

/** Runs the queued frame(s) like a browser frame callback would. */
export function flushFrame(): void {
  act(() => {
    const frames = pendingFrames;
    pendingFrames = [];
    for (const frame of frames) frame.callback(0);
  });
}

/** Where `[data-drop-host]` sits on screen, in CSS px. */
export const HOST_RECT = new DOMRect(100, 50, 800, 600);
/** Where the hovered folder card sits inside that frame. */
export const CARD_RECT = new DOMRect(140, 130, 700, 64);

/** A folder card as SongCard renders it: `data-folder-id` on the outer div and
 *  a descendant the hit test can land on. Its rect is stubbed per test. */
export function mountFolderCard(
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
export function hitTestReturns(element: Element | null): void {
  Object.defineProperty(document, "elementFromPoint", {
    value: () => element,
    configurable: true,
    writable: true,
  });
}


/** Classifies a path as a directory when it is the folder constant. */
export function probeWithFolder(folderPath: string): void {
  vi.mocked(probeUploadPath).mockImplementation((path: string) =>
    Promise.resolve(
      path === folderPath
        ? { kind: "not-a-file" }
        : { kind: "file", size: 1024 },
    ),
  );
}

export function setupUploadDropZoneTest(mocks: {
  storeState: {
    currentFolderId: string;
    rootFolders: unknown[];
    folderHistory: { id: string; name: string }[];
  };
  tauri: {
    handler: ((event: { payload: unknown }) => void) | null;
    unlisten: { mockClear: () => void };
    registered: number;
  };
}): void {
  const { storeState, tauri } = mocks;
  storeState.currentFolderId = "FOLDER-1";
  storeState.rootFolders = [];
  storeState.folderHistory = [];
  tauri.handler = null;
  tauri.registered = 0;
  tauri.unlisten.mockClear();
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
}

export function cleanupUploadDropZoneTest(): void {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
}

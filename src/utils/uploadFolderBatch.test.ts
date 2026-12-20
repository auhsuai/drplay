// P12c1: one folder -> one queued batch.
//
// The order of the steps is the contract (register -> scan -> plan -> (empty?)
// -> token -> create folders -> map files -> enqueue), and the per-file parent
// id is what makes a folder upload more than "a flat pile of files": every file
// must land in the Drive folder that mirrors its local directory, while sharing
// ONE batch id so the panel can group them. The dropped folder itself is part of
// the tree (the scan never reports the root), so its own name is created under
// the caller's parent and everything else nests beneath it. These tests pin the
// order, the parent mapping, the empty-folder shortcut and the busy guard.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { getValidToken } from "./tokenRefresh";
import { enqueueUploads } from "./uploadQueue";
import { resetPathGatesForTests } from "./uploadPathGate";
import { parentDirOf, type UploadTree } from "./uploadFolderPlan";
import {
  FolderUploadError,
  resetFolderUploadForTests,
  startFolderUpload,
  type FolderUploadOutcome,
} from "./uploadFolderBatch";
import { UploadFolderCreateError } from "./uploadFolderCreate";

const { createTreeMock } = vi.hoisted(() => ({
  createTreeMock:
    vi.fn<
      (
        token: string,
        parentId: string,
        dirs: string[],
        batchId: string,
      ) => Promise<Record<string, string>>
    >(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("./tokenRefresh", () => ({ getValidToken: vi.fn() }));
vi.mock("./uploadQueue", () => ({ enqueueUploads: vi.fn(() => []) }));
vi.mock("./errorLog", () => ({ captureError: vi.fn(() => Promise.resolve()) }));
// The real `createFolderTree` talks to Drive and db.kv; only its ERROR CLASS
// matters here (the orchestration re-wraps it), so the mock ships a stand-in
// with the same `code`/`relativeDir` contract.
vi.mock("./uploadFolderCreate", () => {
  class MockUploadFolderCreateError extends Error {
    readonly code = "folder_create_failed";
    readonly relativeDir: string;
    readonly reason: unknown;

    constructor(relativeDir: string, reason?: unknown) {
      super(`folder_create_failed: cannot create the folder "${relativeDir}"`);
      this.name = "UploadFolderCreateError";
      this.relativeDir = relativeDir;
      this.reason = reason;
    }
  }
  return {
    UploadFolderCreateError: MockUploadFolderCreateError,
    createFolderTree: createTreeMock,
  };
});

const TOKEN = "token-secret-123";
const ROOT_ID = "drive-parent-1";
/** A Windows root on purpose: the file paths must be joined with `\`. */
const FOLDER = "C:\\Music\\Live 2024";
/** The dropped folder's own name: the Drive folder created UNDER `ROOT_ID`. */
const FOLDER_KEY = "Live 2024";
const FOLDER_ID = "id-root";

const TREE: UploadTree = {
  dirs: ["Album", "Album/Disc 1"],
  files: [
    { relativePath: "Album/01.mp3", size: 1024 },
    { relativePath: "Album/Disc 1/02.flac", size: 2048 },
  ],
  truncated: false,
  skipped: 0,
};

/** Commands the orchestration sent, in order. */
function commands(): string[] {
  return vi.mocked(invoke).mock.calls.map((call) => call[0]);
}

function dirsPassedToCreate(): string[] {
  const first = createTreeMock.mock.calls[0];
  if (!first) throw new Error("createFolderTree was never called");
  return first[2];
}

function enqueuedInputs() {
  const calls = vi.mocked(enqueueUploads).mock.calls;
  const first = calls[0];
  if (!first) throw new Error("enqueueUploads was never called");
  return first[0];
}

/** Awaits a call that must reject and hands back the typed error, so each test
 *  asserts on `code` without a cast. */
async function rejectionOf(
  call: Promise<FolderUploadOutcome>,
): Promise<FolderUploadError> {
  try {
    await call;
  } catch (err: unknown) {
    if (err instanceof FolderUploadError) return err;
    throw err;
  }
  throw new Error("expected startFolderUpload to reject");
}

beforeEach(() => {
  resetPathGatesForTests();
  resetFolderUploadForTests();
  vi.mocked(invoke).mockReset();
  vi.mocked(getValidToken).mockReset();
  vi.mocked(enqueueUploads).mockReset();
  vi.mocked(enqueueUploads).mockReturnValue([]);
  createTreeMock.mockReset();
  // Default happy path: the scope is granted and the scan answers TREE.
  vi.mocked(invoke).mockImplementation((command: string) => {
    if (command === "register_upload_path") return Promise.resolve(undefined);
    if (command === "scan_upload_tree") return Promise.resolve(TREE);
    return Promise.resolve(undefined);
  });
  vi.mocked(getValidToken).mockResolvedValue(TOKEN);
  createTreeMock.mockResolvedValue({
    [FOLDER_KEY]: FOLDER_ID,
    [`${FOLDER_KEY}/Album`]: "id-album",
    [`${FOLDER_KEY}/Album/Disc 1`]: "id-disc-1",
  });
});

describe("startFolderUpload — the happy path", () => {
  it("registers, scans, creates the tree and enqueues one file per folder", async () => {
    const outcome = await startFolderUpload(FOLDER, ROOT_ID);

    // 1-2: the scope first, then the single scan call.
    expect(commands()).toEqual(["register_upload_path", "scan_upload_tree"]);
    expect(vi.mocked(invoke).mock.calls[1]?.[1]).toEqual({ path: FOLDER });

    // 7: the scan's dirs are re-rooted under the dropped folder's own name, in
    // the scan's parent-first order (the root itself first).
    expect(dirsPassedToCreate()).toEqual([
      FOLDER_KEY,
      `${FOLDER_KEY}/Album`,
      `${FOLDER_KEY}/Album/Disc 1`,
    ]);
    expect(createTreeMock.mock.calls[0]?.[0]).toBe(TOKEN);
    expect(createTreeMock.mock.calls[0]?.[1]).toBe(ROOT_ID);

    const inputs = enqueuedInputs();
    expect(inputs).toHaveLength(2);
    expect(inputs[0]).toEqual({
      filePath: "C:\\Music\\Live 2024\\Album\\01.mp3",
      fileName: "01.mp3",
      mimeType: "audio/mpeg",
      totalSize: 1024,
      parentId: "id-album",
      relativePath: "Album/01.mp3",
      folderName: "Live 2024",
      batchId: createTreeMock.mock.calls[0]?.[3],
    });
    expect(inputs[1]).toEqual({
      filePath: "C:\\Music\\Live 2024\\Album\\Disc 1\\02.flac",
      fileName: "02.flac",
      mimeType: "audio/flac",
      totalSize: 2048,
      parentId: "id-disc-1",
      relativePath: "Album/Disc 1/02.flac",
      folderName: "Live 2024",
      batchId: createTreeMock.mock.calls[0]?.[3],
    });

    // One batch for the whole folder; the batch parent is the folder created
    // for the drop (a per-file `parentId` overrides it inside the queue).
    const batchIds = new Set(inputs.map((input) => input.batchId));
    expect(batchIds.size).toBe(1);
    expect(vi.mocked(enqueueUploads).mock.calls[0]?.[1]).toBe(FOLDER_ID);

    expect(outcome).toEqual({
      enqueued: 2,
      skippedFiles: 0,
      skippedEntries: 0,
      truncated: false,
      createdFolders: 3,
    });
  });

  it("creates the dropped folder itself under the caller's parent, then nests its subdirectories beneath it", async () => {
    vi.mocked(invoke).mockImplementation((command: string) =>
      command === "scan_upload_tree"
        ? Promise.resolve({
            dirs: ["Album", "Album/Disc 1", "Bonus"],
            files: [{ relativePath: "Bonus/01.mp3", size: 1 }],
            truncated: false,
            skipped: 0,
          })
        : Promise.resolve(undefined),
    );
    createTreeMock.mockResolvedValue({
      [FOLDER_KEY]: FOLDER_ID,
      [`${FOLDER_KEY}/Album`]: "id-album",
      [`${FOLDER_KEY}/Album/Disc 1`]: "id-disc-1",
      [`${FOLDER_KEY}/Bonus`]: "id-bonus",
    });

    await startFolderUpload(FOLDER, ROOT_ID);

    const dirs = dirsPassedToCreate();
    // The dropped folder's own name first, directly under the caller's parent,
    // then every scanned subdirectory beneath it - nothing at the top level of
    // ROOT_ID except the folder the user dropped.
    expect(dirs).toEqual([
      FOLDER_KEY,
      `${FOLDER_KEY}/Album`,
      `${FOLDER_KEY}/Album/Disc 1`,
      `${FOLDER_KEY}/Bonus`,
    ]);
    expect(createTreeMock.mock.calls[0]?.[1]).toBe(ROOT_ID);

    // Parent-before-child holds by position: every key's parent is created
    // earlier in the same list (the create step resolves parents from it).
    for (const [index, dir] of dirs.entries()) {
      const parent = parentDirOf(dir);
      if (parent === "") {
        expect(dir).toBe(FOLDER_KEY);
        continue;
      }
      const parentIndex = dirs.indexOf(parent);
      expect(parentIndex).toBeGreaterThanOrEqual(0);
      expect(parentIndex).toBeLessThan(index);
    }
  });

  it("puts a file that sits at the picked root inside the new folder, not the caller's", async () => {
    vi.mocked(invoke).mockImplementation((command: string) =>
      command === "scan_upload_tree"
        ? Promise.resolve({
            dirs: ["Album"],
            files: [
              { relativePath: "top.mp3", size: 10 },
              { relativePath: "Album/deep.mp3", size: 20 },
            ],
            truncated: false,
            skipped: 0,
          })
        : Promise.resolve(undefined),
    );
    createTreeMock.mockResolvedValue({
      [FOLDER_KEY]: FOLDER_ID,
      [`${FOLDER_KEY}/Album`]: "id-album",
    });

    await startFolderUpload(FOLDER, ROOT_ID);

    const inputs = enqueuedInputs();
    // The whole point of the fix: a root-level file belongs to the dropped
    // folder itself, never dumped next to it in the caller's folder.
    expect(inputs[0]?.parentId).toBe(FOLDER_ID);
    expect(inputs[0]?.parentId).not.toBe(ROOT_ID);
    // Its queue-side path stays relative to the PICKED ROOT (unchanged).
    expect(inputs[0]?.relativePath).toBe("top.mp3");
    expect(inputs[1]?.parentId).toBe("id-album");
    expect(inputs[1]?.relativePath).toBe("Album/deep.mp3");
  });

  it("reports the skip counts and the truncation flag it was given", async () => {
    vi.mocked(invoke).mockImplementation((command: string) =>
      command === "scan_upload_tree"
        ? Promise.resolve({
            dirs: [],
            files: [{ relativePath: "a.mp3", size: 1 }],
            truncated: true,
            skipped: 3,
          })
        : Promise.resolve(undefined),
    );
    createTreeMock.mockResolvedValue({ [FOLDER_KEY]: FOLDER_ID });

    const outcome = await startFolderUpload(FOLDER, ROOT_ID);

    expect(outcome).toEqual({
      enqueued: 1,
      skippedFiles: 0,
      skippedEntries: 3,
      truncated: true,
      createdFolders: 1,
    });
  });
});

describe("startFolderUpload — nothing to upload", () => {
  it("creates no Drive folders and enqueues nothing for a folder with no files", async () => {
    vi.mocked(invoke).mockImplementation((command: string) =>
      command === "scan_upload_tree"
        ? Promise.resolve({
            dirs: ["Notes"],
            files: [],
            truncated: false,
            skipped: 1,
          })
        : Promise.resolve(undefined),
    );

    const outcome = await startFolderUpload(FOLDER, ROOT_ID);

    // An empty shell of folders on the user's Drive is worse than no upload:
    // not even the dropped folder's own name is created.
    expect(createTreeMock).not.toHaveBeenCalled();
    expect(enqueueUploads).not.toHaveBeenCalled();
    // No token read either: the answer needs no credentials.
    expect(getValidToken).not.toHaveBeenCalled();
    expect(outcome).toEqual({
      enqueued: 0,
      skippedFiles: 0,
      skippedEntries: 1,
      truncated: false,
      createdFolders: 0,
    });
  });

  it("uploads a folder that contains only non-media files instead of skipping it", async () => {
    vi.mocked(invoke).mockImplementation((command: string) =>
      command === "scan_upload_tree"
        ? Promise.resolve({
            dirs: ["Notes"],
            files: [{ relativePath: "Notes/readme.txt", size: 10 }],
            truncated: false,
            skipped: 1,
          })
        : Promise.resolve(undefined),
    );
    createTreeMock.mockResolvedValue({
      [FOLDER_KEY]: FOLDER_ID,
      [`${FOLDER_KEY}/Notes`]: "id-notes",
    });

    const outcome = await startFolderUpload(FOLDER, ROOT_ID);

    expect(dirsPassedToCreate()).toEqual([FOLDER_KEY, `${FOLDER_KEY}/Notes`]);
    const inputs = enqueuedInputs();
    expect(inputs).toEqual([
      {
        filePath: "C:\\Music\\Live 2024\\Notes\\readme.txt",
        fileName: "readme.txt",
        mimeType: "application/octet-stream",
        totalSize: 10,
        parentId: "id-notes",
        relativePath: "Notes/readme.txt",
        folderName: "Live 2024",
        batchId: createTreeMock.mock.calls[0]?.[3],
      },
    ]);
    expect(outcome).toEqual({
      enqueued: 1,
      skippedFiles: 0,
      skippedEntries: 1,
      truncated: false,
      createdFolders: 2,
    });
  });

  it("enqueues arbitrary file types: .zip, .exe, extensionless, .nrg", async () => {
    vi.mocked(invoke).mockImplementation((command: string) =>
      command === "scan_upload_tree"
        ? Promise.resolve({
            dirs: [],
            files: [
              { relativePath: "archive.zip", size: 1 },
              { relativePath: "setup.exe", size: 2 },
              { relativePath: "README", size: 3 },
              { relativePath: "disc.nrg", size: 4 },
            ],
            truncated: false,
            skipped: 0,
          })
        : Promise.resolve(undefined),
    );
    createTreeMock.mockResolvedValue({ [FOLDER_KEY]: FOLDER_ID });

    const outcome = await startFolderUpload(FOLDER, ROOT_ID);

    const inputs = enqueuedInputs();
    expect(inputs.map((file) => file.relativePath)).toEqual([
      "archive.zip",
      "setup.exe",
      "README",
      "disc.nrg",
    ]);
    expect(inputs.map((file) => file.mimeType)).toEqual([
      "application/octet-stream",
      "application/octet-stream",
      "application/octet-stream",
      "application/octet-stream",
    ]);
    expect(outcome.enqueued).toBe(4);
    expect(outcome.skippedFiles).toBe(0);
  });
});

describe("startFolderUpload — failures", () => {
  it("reports a scan rejection as folder_scan_failed and enqueues nothing", async () => {
    vi.mocked(invoke).mockImplementation((command: string) =>
      command === "scan_upload_tree"
        ? Promise.reject(new Error("cannot scan"))
        : Promise.resolve(undefined),
    );

    const error = await rejectionOf(startFolderUpload(FOLDER, ROOT_ID));

    expect(error).toBeInstanceOf(FolderUploadError);
    expect(error.code).toBe("folder_scan_failed");
    expect(createTreeMock).not.toHaveBeenCalled();
    expect(enqueueUploads).not.toHaveBeenCalled();
  });

  it("refuses a malformed scan answer instead of crashing on it", async () => {
    vi.mocked(invoke).mockImplementation((command: string) =>
      command === "scan_upload_tree"
        ? Promise.resolve({ dirs: "nope", files: [] })
        : Promise.resolve(undefined),
    );

    const error = await rejectionOf(startFolderUpload(FOLDER, ROOT_ID));

    expect(error.code).toBe("folder_scan_failed");
    expect(enqueueUploads).not.toHaveBeenCalled();
  });

  it("reports a scope rejection as folder_scan_failed without scanning", async () => {
    vi.mocked(invoke).mockImplementation((command: string) =>
      command === "register_upload_path"
        ? Promise.reject(new Error("not a scope path"))
        : Promise.resolve(TREE),
    );

    const error = await rejectionOf(startFolderUpload(FOLDER, ROOT_ID));

    expect(error.code).toBe("folder_scan_failed");
    expect(commands()).not.toContain("scan_upload_tree");
  });

  it("reports a missing token as auth after the scan, without creating folders", async () => {
    vi.mocked(getValidToken).mockResolvedValue(null);

    const error = await rejectionOf(startFolderUpload(FOLDER, ROOT_ID));

    expect(error.code).toBe("auth");
    expect(commands()).toContain("scan_upload_tree");
    expect(createTreeMock).not.toHaveBeenCalled();
    expect(enqueueUploads).not.toHaveBeenCalled();
  });

  it("keeps the relative directory of a failed Drive create", async () => {
    createTreeMock.mockRejectedValue(
      new UploadFolderCreateError(
        `${FOLDER_KEY}/Album/Disc 1`,
        new Error("drive said no"),
      ),
    );

    const error = await rejectionOf(startFolderUpload(FOLDER, ROOT_ID));

    expect(error.code).toBe("folder_create_failed");
    // Relative path only: an absolute path is not log/report material.
    expect(error.message).toContain("Album/Disc 1");
    expect(error.message).not.toContain("C:\\Music");
    expect(enqueueUploads).not.toHaveBeenCalled();
  });

  it("surfaces a failure to create the dropped folder itself without leaking the disk path", async () => {
    createTreeMock.mockRejectedValue(
      new UploadFolderCreateError(FOLDER_KEY, new Error("drive said no")),
    );

    const error = await rejectionOf(startFolderUpload(FOLDER, ROOT_ID));

    expect(error.code).toBe("folder_create_failed");
    // The folder NAME is the relative path of the root: no absolute path, and
    // the name is not repeated as "Live 2024/Live 2024".
    expect(error.message).toContain(FOLDER_KEY);
    expect(error.message).not.toContain("Live 2024/Live 2024");
    expect(error.message).not.toContain("C:\\");
    expect(error.message).not.toContain(TOKEN);
    expect(enqueueUploads).not.toHaveBeenCalled();
  });
});

describe("startFolderUpload — busy guard", () => {
  it("refuses a second call while the first is still scanning", async () => {
    let finishScan: (tree: UploadTree) => void = () => undefined;
    vi.mocked(invoke).mockImplementation((command: string) => {
      if (command === "scan_upload_tree") {
        return new Promise<UploadTree>((resolve) => {
          finishScan = resolve;
        });
      }
      return Promise.resolve(undefined);
    });

    const first = startFolderUpload(FOLDER, ROOT_ID);
    // Let the first call reach the (deliberately unresolved) scan.
    await new Promise((resolve) => setTimeout(resolve, 0));
    const refusal = await rejectionOf(
      startFolderUpload("C:\\Music\\Other", ROOT_ID),
    );
    expect(refusal.code).toBe("folder_upload_busy");

    finishScan(TREE);
    await first;
    // One scan for two calls: the second never touched the disk.
    expect(commands().filter((cmd) => cmd === "scan_upload_tree")).toHaveLength(
      1,
    );
  });

  it("accepts a new call once the first one settled", async () => {
    await startFolderUpload(FOLDER, ROOT_ID);
    createTreeMock.mockClear();

    await startFolderUpload(FOLDER, ROOT_ID);

    expect(createTreeMock).toHaveBeenCalledTimes(1);
  });
});

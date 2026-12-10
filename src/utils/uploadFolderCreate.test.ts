// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../db/db";
import { captureError } from "./errorLog";
import { USER_EMAIL_KEY } from "./storageKeys";
import { UPLOAD_SESSION_TTL_MS } from "./uploadSessionStore";
import {
  UPLOAD_FOLDER_MAP_KEY_PREFIX,
  UploadFolderCreateError,
  createFolderTree,
  withMissingAncestors,
} from "./uploadFolderCreate";

// Drive has no "upload this folder" call, so a folder upload is: create each
// directory, remember relDir -> folderId, then upload every file into its own
// folder. This suite pins the three things that make that safe: creation ORDER
// (a parent must exist before its child), IDEMPOTENCY (a second call for the
// same batch creates nothing) and FAILURE (a rejected create is reported, not
// swallowed, and what already exists stays remembered).

type FolderItem = { id: string; name: string; mimeType: string };

const { createFolderMock } = vi.hoisted(() => ({
  createFolderMock:
    vi.fn<
      (token: string, name: string, parentId: string) => Promise<FolderItem>
    >(),
}));

vi.mock("./driveFiles", () => ({ createFolder: createFolderMock }));
vi.mock("./errorLog", () => ({ captureError: vi.fn(() => Promise.resolve()) }));

const TOKEN = "token-secret-123";
const ROOT = "root-folder-id";
const BATCH = "batch-1";

/** Drive answers with the metadata of the folder it created. */
function folderItem(name: string): FolderItem {
  return {
    id: `id-${name}`,
    name,
    mimeType: "application/vnd.google-apps.folder",
  };
}

type StoredMap = {
  userEmail?: string;
  createdAt: number;
  dirs: string[];
  map: Record<string, string>;
};

async function storedMap(batchId = BATCH): Promise<StoredMap | undefined> {
  const row = await db.kv.get(`${UPLOAD_FOLDER_MAP_KEY_PREFIX}${batchId}`);
  return row?.value as StoredMap | undefined;
}

function names(): string[] {
  return createFolderMock.mock.calls.map((call) => call[1]);
}

function parents(): string[] {
  return createFolderMock.mock.calls.map((call) => call[2]);
}

beforeEach(async () => {
  await db.kv.clear();
  createFolderMock.mockReset();
  vi.mocked(captureError).mockClear();
  createFolderMock.mockImplementation((_token, name) =>
    Promise.resolve(folderItem(name)),
  );
});

describe("withMissingAncestors", () => {
  it("creates an ancestor the scan did not list, parent before child", () => {
    expect(withMissingAncestors(["a/b/c"])).toEqual(["a", "a/b", "a/b/c"]);
  });

  it("keeps the scan's own order and never duplicates a directory", () => {
    expect(withMissingAncestors(["a", "a/b", "a/b/c"])).toEqual([
      "a",
      "a/b",
      "a/b/c",
    ]);
    expect(withMissingAncestors(["a/b", "a"])).toEqual(["a", "a/b"]);
  });
});

describe("createFolderTree", () => {
  it("creates every directory in order, filing each under its parent", async () => {
    const map = await createFolderTree(
      TOKEN,
      ROOT,
      ["a", "a/b", "a/b/c"],
      BATCH,
    );

    expect(names()).toEqual(["a", "b", "c"]);
    // First level goes into the batch's parent; every child into the id its
    // parent got back from Drive.
    expect(parents()).toEqual([ROOT, "id-a", "id-b"]);
    expect(createFolderMock.mock.calls.map((call) => call[0])).toEqual([
      TOKEN,
      TOKEN,
      TOKEN,
    ]);
    expect(map).toEqual({ a: "id-a", "a/b": "id-b", "a/b/c": "id-c" });
  });

  it("creates nothing the second time and returns the same map", async () => {
    const first = await createFolderTree(
      TOKEN,
      ROOT,
      ["a", "a/b", "a/b/c"],
      BATCH,
    );
    createFolderMock.mockClear();

    const second = await createFolderTree(
      TOKEN,
      ROOT,
      ["a", "a/b", "a/b/c"],
      BATCH,
    );

    expect(createFolderMock).not.toHaveBeenCalled();
    expect(second).toEqual(first);
  });

  it("only creates the directories a previous run did not reach", async () => {
    await createFolderTree(TOKEN, ROOT, ["a"], BATCH);
    createFolderMock.mockClear();

    const map = await createFolderTree(TOKEN, ROOT, ["a", "a/b"], BATCH);

    expect(names()).toEqual(["b"]);
    expect(parents()).toEqual(["id-a"]);
    expect(map).toEqual({ a: "id-a", "a/b": "id-b" });
  });

  it("persists the map in kv, with the created dirs and a timestamp", async () => {
    await createFolderTree(TOKEN, ROOT, ["a", "a/b"], BATCH);

    const stored = await storedMap();
    expect(stored?.map).toEqual({ a: "id-a", "a/b": "id-b" });
    expect(stored?.dirs).toEqual(["a", "a/b"]);
    expect(typeof stored?.createdAt).toBe("number");
    // The token is a credential: it must never reach the kv row.
    expect(JSON.stringify(stored)).not.toContain(TOKEN);
  });

  it("stamps the row with the account that wrote it (P12d)", async () => {
    localStorage.setItem(USER_EMAIL_KEY, "a@example.com");
    try {
      await createFolderTree(TOKEN, ROOT, ["a"], BATCH);

      // Without an owner the logout wipe cannot tell whose tree this is, so
      // every write names the current account (the same rule putUploadSession
      // follows for the session rows).
      expect((await storedMap())?.userEmail).toBe("a@example.com");
    } finally {
      localStorage.removeItem(USER_EMAIL_KEY);
    }
  });

  it("still continues from a legacy map written before P12d (no userEmail)", async () => {
    await db.kv.put({
      key: `${UPLOAD_FOLDER_MAP_KEY_PREFIX}${BATCH}`,
      value: { createdAt: Date.now(), dirs: ["a"], map: { a: "id-legacy-a" } },
    });

    const map = await createFolderTree(TOKEN, ROOT, ["a", "a/b"], BATCH);

    // Backward compatible: the ids already on Drive are reused, not duplicated.
    expect(names()).toEqual(["b"]);
    expect(parents()).toEqual(["id-legacy-a"]);
    expect(map).toEqual({ a: "id-legacy-a", "a/b": "id-b" });
  });

  it("keeps two batches apart", async () => {
    await createFolderTree(TOKEN, ROOT, ["a"], "batch-1");
    createFolderMock.mockClear();
    await createFolderTree(TOKEN, ROOT, ["a"], "batch-2");

    expect(names()).toEqual(["a"]);
    expect(await storedMap("batch-1")).toBeDefined();
    expect(await storedMap("batch-2")).toBeDefined();
  });

  it("rejects with a coded error and remembers what it already created", async () => {
    createFolderMock.mockImplementation((_token, name) =>
      name === "b"
        ? Promise.reject(new Error(`drive said no for ${name}`))
        : Promise.resolve(folderItem(name)),
    );

    const attempt = createFolderTree(TOKEN, ROOT, ["a", "a/b"], BATCH);

    await expect(attempt).rejects.toBeInstanceOf(UploadFolderCreateError);
    await expect(attempt).rejects.toMatchObject({
      code: "folder_create_failed",
      relativeDir: "a/b",
    });
    // The failure is reported (never swallowed) and the message names the folder
    // rather than leaking a token.
    expect(vi.mocked(captureError)).toHaveBeenCalledTimes(1);
    const report = vi.mocked(captureError).mock.calls[0]?.[0];
    expect(report?.source).toBe("uploadFolderCreate");
    expect(report?.message).toContain("a/b");
    expect(report?.message).not.toContain(TOKEN);

    // Partial progress is persisted so a retry continues instead of creating a
    // second "a".
    const stored = await storedMap();
    expect(stored?.map).toEqual({ a: "id-a" });
    expect(stored?.dirs).toEqual(["a"]);
  });

  it("ignores a map older than the 7-day session TTL", async () => {
    await db.kv.put({
      key: `${UPLOAD_FOLDER_MAP_KEY_PREFIX}${BATCH}`,
      value: {
        createdAt: Date.now() - UPLOAD_SESSION_TTL_MS - 1000,
        dirs: ["a"],
        map: { a: "id-stale" },
      },
    });

    const map = await createFolderTree(TOKEN, ROOT, ["a"], BATCH);

    expect(names()).toEqual(["a"]);
    expect(map).toEqual({ a: "id-a" });
  });

  it("creates nothing when the tree has no directories", async () => {
    const map = await createFolderTree(TOKEN, ROOT, [], BATCH);

    expect(createFolderMock).not.toHaveBeenCalled();
    expect(map).toEqual({});
    expect(await storedMap()).toBeUndefined();
  });
});

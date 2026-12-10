// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db, type UploadSessionRow } from "../db/db";
import { captureError } from "./errorLog";
import { USER_EMAIL_KEY } from "./storageKeys";
import {
  UPLOAD_SESSION_TTL_MS,
  deleteUploadSession,
  listResumableUploadSessions,
  patchUploadSession,
  pruneExpiredUploadSessions,
  putUploadSession,
  wipeUploadSessionsForUser,
} from "./uploadSessionStore";

// The store is called from the scheduler's synchronous paths (progress events,
// terminal transitions), so a Dexie failure must be contained + logged, never
// thrown into the caller. errorLog is mocked: this suite asserts the reporting,
// not the error-log table.
vi.mock("./errorLog", () => ({ captureError: vi.fn(() => Promise.resolve()) }));

const ACCOUNT_A = "a@example.com";
const ACCOUNT_B = "b@example.com";
const DAY_MS = 24 * 60 * 60 * 1000;

function row(overrides: Partial<UploadSessionRow> = {}): UploadSessionRow {
  return {
    uploadId: "up-1",
    userEmail: ACCOUNT_A,
    filePath: "C:\\music\\a.mp3",
    parentId: "folder-1",
    fileName: "a.mp3",
    mimeType: "audio/mpeg",
    totalSize: 2048,
    chunkSize: 8 * 1024 * 1024,
    sessionUri: "https://upload.example/session/SECRET-1",
    uploadedBytes: 512,
    status: "uploading",
    updatedAt: Date.now(),
    ...overrides,
  };
}

function signIn(email: string): void {
  localStorage.setItem(USER_EMAIL_KEY, email);
}

beforeEach(async () => {
  localStorage.clear();
  signIn(ACCOUNT_A);
  vi.mocked(captureError).mockClear();
  await db.uploadSessions.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("uploadSessionStore — CRUD", () => {
  it("stores a row under the current account and hands it back", async () => {
    await putUploadSession(row());

    const rows = await listResumableUploadSessions();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      uploadId: "up-1",
      userEmail: ACCOUNT_A,
      filePath: "C:\\music\\a.mp3",
      parentId: "folder-1",
      fileName: "a.mp3",
      mimeType: "audio/mpeg",
      totalSize: 2048,
      sessionUri: "https://upload.example/session/SECRET-1",
      uploadedBytes: 512,
      status: "uploading",
    });
  });

  it("overwrites the same upload id instead of duplicating it", async () => {
    await putUploadSession(row());
    await putUploadSession(row({ uploadedBytes: 1024, status: "paused" }));

    expect(await db.uploadSessions.count()).toBe(1);
    // Keyed by account+id: the second put replaced the first row.
    const stored = await db.uploadSessions.get([ACCOUNT_A, "up-1"]);
    expect(stored).toMatchObject({ uploadedBytes: 1024, status: "paused" });
  });

  it("patches only the given fields and refreshes updatedAt", async () => {
    const created = 1_000;
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(created);
    await putUploadSession(row({ updatedAt: created }));

    nowSpy.mockReturnValue(created + 5_000);
    await patchUploadSession("up-1", {
      uploadedBytes: 1536,
      status: "paused",
    });

    const stored = await db.uploadSessions.get([ACCOUNT_A, "up-1"]);
    expect(stored).toMatchObject({
      uploadedBytes: 1536,
      status: "paused",
      // The write itself is the TTL clock: every mutation re-arms the session.
      updatedAt: created + 5_000,
      // Untouched fields survive a partial patch.
      totalSize: 2048,
      sessionUri: "https://upload.example/session/SECRET-1",
    });
  });

  it("deletes one row without touching the others", async () => {
    await putUploadSession(row());
    await putUploadSession(row({ uploadId: "up-2" }));

    await deleteUploadSession("up-1");

    expect(await db.uploadSessions.get([ACCOUNT_A, "up-1"])).toBeUndefined();
    expect(await db.uploadSessions.get([ACCOUNT_A, "up-2"])).toBeDefined();
  });
});

describe("uploadSessionStore — TTL", () => {
  it("does not hand back a session older than the TTL", async () => {
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    await putUploadSession(row({ uploadId: "fresh", updatedAt: now - DAY_MS }));
    await putUploadSession(
      row({ uploadId: "stale", updatedAt: now - 8 * DAY_MS }),
    );

    const rows = await listResumableUploadSessions();
    expect(rows.map((r) => r.uploadId)).toEqual(["fresh"]);
    // Expiry is a read filter, not a delete: the row stays until prune runs.
    expect(await db.uploadSessions.count()).toBe(2);
    expect(UPLOAD_SESSION_TTL_MS).toBe(7 * DAY_MS);
  });

  it("prunes only the expired rows and reports how many it removed", async () => {
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    await putUploadSession(row({ uploadId: "fresh", updatedAt: now - DAY_MS }));
    await putUploadSession(
      row({ uploadId: "stale-1", updatedAt: now - 8 * DAY_MS }),
    );
    await putUploadSession(
      row({
        uploadId: "stale-2",
        status: "failed",
        updatedAt: now - 30 * DAY_MS,
      }),
    );

    await expect(pruneExpiredUploadSessions()).resolves.toBe(2);
    expect(await db.uploadSessions.count()).toBe(1);
    expect(await db.uploadSessions.get([ACCOUNT_A, "fresh"])).toBeDefined();
  });

  it("keeps failed rows out of the resumable set on the way in", async () => {
    await putUploadSession(row());
    await putUploadSession(row({ uploadId: "dead", status: "failed" }));

    const rows = await listResumableUploadSessions();
    expect(rows.map((r) => r.uploadId)).toEqual(["up-1"]);
  });
});

describe("uploadSessionStore — account scope", () => {
  it("never shows another account's sessions", async () => {
    await putUploadSession(row());

    signIn(ACCOUNT_B);
    expect(await listResumableUploadSessions()).toHaveLength(0);
    // Prune is per account too: A's live row is not this account's business.
    await expect(pruneExpiredUploadSessions()).resolves.toBe(0);
    expect(await db.uploadSessions.count()).toBe(1);

    signIn(ACCOUNT_A);
    expect(await listResumableUploadSessions()).toHaveLength(1);
  });

  it("stamps the active account instead of trusting the caller's row", async () => {
    // A row built for B while A is signed in can only ever land under A.
    await putUploadSession(row({ userEmail: ACCOUNT_B }));

    const stored = await db.uploadSessions.get([ACCOUNT_A, "up-1"]);
    expect(stored).toBeDefined();
    expect(await db.uploadSessions.get([ACCOUNT_B, "up-1"])).toBeUndefined();
  });

  it("patches and deletes by account+id, so B cannot touch A's row", async () => {
    await putUploadSession(row());

    signIn(ACCOUNT_B);
    await patchUploadSession("up-1", { uploadedBytes: 1 });
    await deleteUploadSession("up-1");

    expect(await db.uploadSessions.get([ACCOUNT_A, "up-1"])).toMatchObject({
      uploadedBytes: 512,
    });
  });
});

describe("uploadSessionStore — failure containment", () => {
  it("swallows and logs a write failure", async () => {
    vi.spyOn(db.uploadSessions, "put").mockRejectedValueOnce(
      new Error("QuotaExceededError"),
    );

    await expect(putUploadSession(row())).resolves.toBeUndefined();
    expect(captureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "uploadSessionStore",
      }),
    );
  });

  it("swallows and logs a read failure", async () => {
    vi.spyOn(db.uploadSessions, "where").mockImplementationOnce(() => {
      throw new Error("DatabaseClosedError");
    });

    await expect(listResumableUploadSessions()).resolves.toEqual([]);
    expect(captureError).toHaveBeenCalled();
  });

  it("swallows and logs a patch/delete failure", async () => {
    vi.spyOn(db.uploadSessions, "update").mockRejectedValueOnce(
      new Error("NotFoundError"),
    );
    vi.spyOn(db.uploadSessions, "delete").mockRejectedValueOnce(
      new Error("NotFoundError"),
    );

    await expect(
      patchUploadSession("up-1", { uploadedBytes: 1 }),
    ).resolves.toBeUndefined();
    await expect(deleteUploadSession("up-1")).resolves.toBeUndefined();
    expect(captureError).toHaveBeenCalledTimes(2);
  });
});

// Logout account-boundary wipe (P11): a row holds the resumable session URI — a
// WRITE CREDENTIAL for one Drive file — so it must not outlive the account that
// created it. Account-scoped like every other path here, never rejects on a
// Dexie failure (logout is fire-and-forget), and never logs the URI.
describe("uploadSessionStore — wipeUploadSessionsForUser (logout)", () => {
  it("removes every row of the logged-out account and keeps other accounts' rows", async () => {
    await db.uploadSessions.bulkPut([
      row(),
      row({ uploadId: "up-2", status: "paused" }),
      row({ uploadId: "up-3", status: "failed" }),
      row({ uploadId: "up-b1", userEmail: ACCOUNT_B }),
    ]);

    await expect(wipeUploadSessionsForUser(ACCOUNT_A)).resolves.toBeUndefined();

    expect(await db.uploadSessions.get([ACCOUNT_A, "up-1"])).toBeUndefined();
    expect(await db.uploadSessions.get([ACCOUNT_A, "up-2"])).toBeUndefined();
    expect(await db.uploadSessions.get([ACCOUNT_A, "up-3"])).toBeUndefined();
    // The other account's write credential is untouched.
    expect(await db.uploadSessions.get([ACCOUNT_B, "up-b1"])).toBeDefined();
    expect(await db.uploadSessions.count()).toBe(1);
  });

  it("rejects a blank email BEFORE touching any row", async () => {
    await db.uploadSessions.bulkPut([row()]);

    await expect(wipeUploadSessionsForUser("")).rejects.toThrow(TypeError);
    await expect(wipeUploadSessionsForUser("   ")).rejects.toThrow(/userEmail/);

    expect(await db.uploadSessions.count()).toBe(1);
  });

  it("never rejects when Dexie fails: logs a warn without the session URI", async () => {
    vi.spyOn(db.uploadSessions, "where").mockImplementationOnce(() => {
      throw new Error("DatabaseClosedError");
    });

    await expect(wipeUploadSessionsForUser(ACCOUNT_A)).resolves.toBeUndefined();
    expect(captureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "uploadSessionStore",
      }),
    );
    // The credential must never reach a log line.
    expect(JSON.stringify(vi.mocked(captureError).mock.calls)).not.toContain(
      "SECRET",
    );
  });
});

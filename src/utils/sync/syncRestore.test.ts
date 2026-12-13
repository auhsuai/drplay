/**
 * The "is there anything on the cloud worth restoring?" probe.
 *
 * It runs on the boot path of a fresh install, so the cases that matter are the
 * QUIET ones: a signed-out session, an unconfigured Worker, a network failure —
 * none of them may throw, and none may produce a log line that leaks a token or
 * a document.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const syncClient = vi.hoisted(() => ({
  getDoc: vi.fn(),
  isSyncWorkerConfigured: vi.fn(() => true),
}));
vi.mock("./syncClient", () => syncClient);

const errorLog = vi.hoisted(() => ({ captureError: vi.fn() }));
vi.mock("../errorLog", () => errorLog);

import { probeCloudForRestore } from "./syncRestore";
import type { SyncDocKind } from "./syncClient";

const TOKEN = "test-access-token";
const SETTINGS_AT = "2026-05-01T10:00:00.000Z";
const WATCH_AT = "2026-06-02T10:00:00.000Z";
const COLLECTIONS_AT = "2026-04-03T10:00:00.000Z";

/** One document per kind, each with a usable `updatedAt`. */
function docsByKind(): Record<string, Record<string, unknown>> {
  return {
    settings: { v: 1, updatedAt: SETTINGS_AT, settings: {} },
    "history-watch": { v: 1, updatedAt: WATCH_AT, rows: [] },
    "history-collections": { v: 1, updatedAt: COLLECTIONS_AT, rows: [] },
  };
}

/** Answer every getDoc with `ok` + the matching document. */
function serveAllDocs(): void {
  const docs = docsByKind();
  syncClient.getDoc.mockImplementation((kind: SyncDocKind): Promise<unknown> =>
    Promise.resolve({ status: "ok", data: docs[kind], etag: "etag" }),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  syncClient.isSyncWorkerConfigured.mockReturnValue(true);
});

describe("probeCloudForRestore", () => {
  it("reports found with the NEWEST updatedAt of the documents that exist", async () => {
    serveAllDocs();

    const probe = await probeCloudForRestore(TOKEN);

    expect(probe).toEqual({ status: "found", latestUpdatedAt: WATCH_AT });
  });

  it("reads every document in parallel, without a conditional ETag", async () => {
    serveAllDocs();

    await probeCloudForRestore(TOKEN);

    expect(syncClient.getDoc).toHaveBeenCalledTimes(3);
    for (const kind of ["settings", "history-watch", "history-collections"]) {
      // A conditional GET would answer 304 with no body: the probe must always
      // receive the document itself, so it passes the token only.
      expect(syncClient.getDoc).toHaveBeenCalledWith(kind, TOKEN);
    }
  });

  it("reports empty when the account has no document at all", async () => {
    syncClient.getDoc.mockResolvedValue({ status: "missing" });

    expect(await probeCloudForRestore(TOKEN)).toEqual({ status: "empty" });
    expect(errorLog.captureError).not.toHaveBeenCalled();
  });

  it("still reports found when only one of the three documents exists", async () => {
    syncClient.getDoc.mockImplementation(
      (kind: SyncDocKind): Promise<unknown> =>
        Promise.resolve(
          kind === "settings"
            ? {
                status: "ok",
                data: { v: 1, updatedAt: SETTINGS_AT, settings: {} },
                etag: "e",
              }
            : { status: "missing" },
        ),
    );

    expect(await probeCloudForRestore(TOKEN)).toEqual({
      status: "found",
      latestUpdatedAt: SETTINGS_AT,
    });
  });

  it("fails quietly on a network failure, logging the reason only", async () => {
    syncClient.getDoc.mockResolvedValue({
      status: "failure",
      reason: "network",
    });

    expect(await probeCloudForRestore(TOKEN)).toEqual({ status: "failure" });
    expect(errorLog.captureError).toHaveBeenCalledTimes(1);
    const logged = errorLog.captureError.mock.calls[0]?.[0] as {
      level: string;
      message: string;
    };
    expect(logged.level).toBe("warn");
    expect(logged.message).toContain("network");
    // Nothing identifying may reach the log.
    expect(logged.message).not.toContain(TOKEN);
    expect(logged.message).not.toContain("@");
    for (const at of [SETTINGS_AT, WATCH_AT, COLLECTIONS_AT]) {
      expect(logged.message).not.toContain(at);
    }
  });

  it("treats an expired session as a failure and logs it once", async () => {
    syncClient.getDoc.mockResolvedValue({
      status: "failure",
      reason: "unauthorized",
    });

    expect(await probeCloudForRestore(TOKEN)).toEqual({ status: "failure" });
    expect(errorLog.captureError).toHaveBeenCalledTimes(1);
    expect(
      (errorLog.captureError.mock.calls[0]?.[0] as { message: string }).message,
    ).toContain("unauthorized");
  });

  it("treats an unexpected 304 as a failure instead of 'empty'", async () => {
    syncClient.getDoc.mockResolvedValue({ status: "unchanged" });

    expect(await probeCloudForRestore(TOKEN)).toEqual({ status: "failure" });
    expect(errorLog.captureError).toHaveBeenCalledTimes(1);
  });

  it("never touches the network without a token or a configured Worker", async () => {
    expect(await probeCloudForRestore(null)).toEqual({ status: "failure" });
    expect(await probeCloudForRestore("")).toEqual({ status: "failure" });

    syncClient.isSyncWorkerConfigured.mockReturnValue(false);
    expect(await probeCloudForRestore(TOKEN)).toEqual({ status: "failure" });

    expect(syncClient.getDoc).not.toHaveBeenCalled();
    expect(errorLog.captureError).not.toHaveBeenCalled();
  });

  it("reports a null timestamp when every stored updatedAt is unusable", async () => {
    syncClient.getDoc.mockImplementation(
      (kind: SyncDocKind): Promise<unknown> =>
        Promise.resolve({
          // A hand-edited / older document may hold a number, a bad string, or
          // nothing at all: the probe still found the document, it just cannot
          // date it.
          status: "ok",
          data: kind === "settings" ? { updatedAt: "not-a-date" } : { v: 1 },
          etag: "e",
        }),
    );

    expect(await probeCloudForRestore(TOKEN)).toEqual({
      status: "found",
      latestUpdatedAt: null,
    });
  });

  it("never throws when the client rejects", async () => {
    syncClient.getDoc.mockRejectedValue(new Error(`boom ${TOKEN}`));

    await expect(probeCloudForRestore(TOKEN)).resolves.toEqual({
      status: "failure",
    });
    expect(errorLog.captureError).toHaveBeenCalledTimes(1);
    expect(
      (errorLog.captureError.mock.calls[0]?.[0] as { message: string }).message,
    ).not.toContain(TOKEN);
  });
});

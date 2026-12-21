import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { delay, isTransientStatus, isWorkerRequestMessage, isValidDriveFile, partitionValidFiles, refreshTokenAndRetry } from "./proSync.worker";
import type { SyncRetryState } from "./proSync.worker";

vi.mock("../utils/errorLog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/errorLog")>()),
  captureError: vi.fn().mockResolvedValue(undefined),
}));
describe("isValidDriveFile", () => {
  it("returns true for a file with a non-empty string id", () => {
    expect(
      isValidDriveFile({
        id: "abc123",
        name: "song.mp3",
        mimeType: "audio/mpeg",
      }),
    ).toBe(true);
  });
  it("returns false for an empty string id", () => {
    expect(
      isValidDriveFile({ id: "", name: "song.mp3", mimeType: "audio/mpeg" }),
    ).toBe(false);
  });
  it("returns false when id is undefined", () => {
    expect(isValidDriveFile({ name: "song.mp3", mimeType: "audio/mpeg" })).toBe(
      false,
    );
    expect(
      isValidDriveFile({
        id: undefined,
        name: "song.mp3",
        mimeType: "audio/mpeg",
      }),
    ).toBe(false);
  });
  it("returns false for a non-string id (runtime guard)", () => {
    const f = {
      id: 42,
      name: "song.mp3",
      mimeType: "audio/mpeg",
    } as unknown as Parameters<typeof isValidDriveFile>[0];
    expect(isValidDriveFile(f)).toBe(false);
  });
});
describe("partitionValidFiles", () => {
  it("returns every file and skippedCount 0 when all files have an id", () => {
    const files = [
      { id: "a", name: "a.mp3", mimeType: "audio/mpeg" },
      { id: "b", name: "b.mp3", mimeType: "audio/mpeg" },
    ];
    const { valid, skippedCount } = partitionValidFiles(files);
    expect(skippedCount).toBe(0);
    expect(valid).toHaveLength(2);
    expect(valid.map((f) => f.id)).toEqual(["a", "b"]);
  });
  it("keeps valid files and counts files missing an id", () => {
    const files = [
      { id: "a", name: "a.mp3", mimeType: "audio/mpeg" },
      { name: "no-id.mp3", mimeType: "audio/mpeg" },
      { id: "", name: "empty-id.mp3", mimeType: "audio/mpeg" },
      { id: "b", name: "b.mp3", mimeType: "audio/mpeg" },
    ];
    const { valid, skippedCount } = partitionValidFiles(files);
    expect(skippedCount).toBe(2);
    expect(valid).toHaveLength(2);
    expect(valid.map((f) => f.id)).toEqual(["a", "b"]);
  });
  it("returns an empty valid list and skippedCount equal to the input size when no file has an id", () => {
    const files = [
      { name: "no-id-1.mp3", mimeType: "audio/mpeg" },
      { name: "no-id-2.mp3", mimeType: "audio/mpeg" },
      { id: "", name: "empty-id.mp3", mimeType: "audio/mpeg" },
    ];
    const { valid, skippedCount } = partitionValidFiles(files);
    expect(skippedCount).toBe(3);
    expect(valid).toEqual([]);
  });
  it("handles an empty input without side effects", () => {
    const { valid, skippedCount } = partitionValidFiles([]);
    expect(skippedCount).toBe(0);
    expect(valid).toEqual([]);
  });
});
describe("refreshTokenAndRetry", () => {
  function makeState(count: number, max: number): SyncRetryState {
    return { count, max };
  }
  function makeDeps(waitResult: boolean) {
    const sent: Array<{ type: string }> = [];
    let waitCalls = 0;
    const deps = {
      postMessage: (msg: { type: string }) => {
        sent.push(msg);
      },
      waitForTokenRefresh: () => {
        waitCalls++;
        return Promise.resolve(waitResult);
      },
    };
    return { deps, sent, waitCalls: () => waitCalls };
  }
  it("gives up when count is already at max: returns false, posts NOTHING (caller owns the terminal signal), no wait", async () => {
    const state = makeState(3, 3);
    const { deps, sent, waitCalls } = makeDeps(true);
    const result = await refreshTokenAndRetry(
      state,
      deps,
      "full-sync/startPageToken",
    );
    expect(result).toBe(false);
    // B18-4: the shared 401 helper must never post a terminal signal — the
    // caller decides (posting here double-signaled budget-exhausted failures).
    expect(sent).toEqual([]);
    expect(waitCalls()).toBe(0);
    expect(state.count).toBe(3);
  });
  it("still has retries: posts TOKEN_EXPIRED and waits for a token refresh", async () => {
    const state = makeState(0, 3);
    const { deps, sent, waitCalls } = makeDeps(true);
    const result = await refreshTokenAndRetry(state, deps, "full-sync/files");
    expect(sent).toEqual([{ type: "TOKEN_EXPIRED" }]);
    expect(waitCalls()).toBe(1);
    expect(result).toBe(true);
  });
  it("on successful refresh: resets the retry count to 0 and returns true", async () => {
    const state = makeState(1, 3);
    const { deps, sent, waitCalls } = makeDeps(true);
    const result = await refreshTokenAndRetry(
      state,
      deps,
      "delta-sync/changes",
    );
    expect(result).toBe(true);
    expect(waitCalls()).toBe(1);
    expect(state.count).toBe(0);
    expect(sent).toEqual([{ type: "TOKEN_EXPIRED" }]);
  });
  it("on failed refresh: returns false without resetting the count", async () => {
    const state = makeState(2, 3);
    const { deps, sent, waitCalls } = makeDeps(false);
    const result = await refreshTokenAndRetry(
      state,
      deps,
      "delta-sync/changes",
    );
    expect(result).toBe(false);
    expect(waitCalls()).toBe(1);
    expect(state.count).toBe(3);
    expect(sent).toEqual([{ type: "TOKEN_EXPIRED" }]);
  });
  it("does not post SYNC_ERROR on the retry path even when refresh fails", async () => {
    const state = makeState(0, 3);
    const { deps, sent } = makeDeps(false);
    const result = await refreshTokenAndRetry(state, deps, "full-sync/files");
    expect(result).toBe(false);
    expect(sent).toEqual([{ type: "TOKEN_EXPIRED" }]);
  });
});
describe("isWorkerRequestMessage", () => {
  it("accepts a valid sync message", () => {
    expect(isWorkerRequestMessage({ type: "sync", token: "x" })).toBe(true);
  });
  it("accepts a valid token message", () => {
    expect(isWorkerRequestMessage({ type: "token", token: "x" })).toBe(true);
  });
  it("rejects a message without a token", () => {
    expect(isWorkerRequestMessage({ type: "sync" })).toBe(false);
    expect(isWorkerRequestMessage({ type: "token" })).toBe(false);
  });
  it("rejects a token with the wrong type", () => {
    expect(isWorkerRequestMessage({ type: "sync", token: 42 })).toBe(false);
  });
  it("rejects an unknown message type", () => {
    expect(isWorkerRequestMessage({ type: "garbage", token: "x" })).toBe(false);
  });
  it("rejects null and undefined", () => {
    expect(isWorkerRequestMessage(null)).toBe(false);
    expect(isWorkerRequestMessage(undefined)).toBe(false);
  });
  it("rejects non-object payloads", () => {
    expect(isWorkerRequestMessage("sync")).toBe(false);
    expect(isWorkerRequestMessage(42)).toBe(false);
  });
});
describe("isTransientStatus", () => {
  it("returns true for 429 (rate limit)", () => {
    expect(isTransientStatus(429)).toBe(true);
  });
  it("returns true for 5xx server errors", () => {
    expect(isTransientStatus(500)).toBe(true);
    expect(isTransientStatus(503)).toBe(true);
    expect(isTransientStatus(599)).toBe(true);
  });
  it("returns false for 2xx, 401 and other 4xx", () => {
    expect(isTransientStatus(200)).toBe(false);
    expect(isTransientStatus(401)).toBe(false);
    expect(isTransientStatus(404)).toBe(false);
    expect(isTransientStatus(418)).toBe(false);
  });
});
describe("delay", () => {
  afterEach(() => vi.useRealTimers());
  it("resolves after the requested milliseconds (fake timers, no real wait)", async () => {
    vi.useFakeTimers();
    let resolved = false;
    const pending = delay(1000).then(() => {
      resolved = true;
    });
    await vi.advanceTimersByTimeAsync(1000);
    await pending;
    expect(resolved).toBe(true);
  });
});
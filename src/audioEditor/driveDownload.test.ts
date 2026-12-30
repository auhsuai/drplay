// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";

vi.mock("../utils/errorLog", () => ({
  captureError: vi.fn().mockResolvedValue(undefined),
}));

import {
  AUDIO_DOWNLOAD_CHUNK_SIZE,
  SourceDownloadSession,
  type SourceMeta,
} from "./driveDownload";
import { captureError } from "../utils/errorLog";

const meta: SourceMeta = {
  fileId: "drive-1",
  name: "271.flac",
  sizeBytes: 5 * AUDIO_DOWNLOAD_CHUNK_SIZE + 123,
  md5: "abcdef",
};

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("SourceDownloadSession Range chunk scheduling", () => {
  it("uses 4-8MB chunks, prioritizes first + last, caps 4 parallel, resumes bitmap", async () => {
    expect(AUDIO_DOWNLOAD_CHUNK_SIZE).toBeGreaterThanOrEqual(4 * 1024 * 1024);
    expect(AUDIO_DOWNLOAD_CHUNK_SIZE).toBeLessThanOrEqual(8 * 1024 * 1024);
    const calls: number[] = [];
    const pending = new Map<number, ReturnType<typeof deferred<unknown>>>();
    const done = new Set<number>([3]);
    let active = 0;
    let maxActive = 0;
    const invoke = vi.fn((cmd: string, args: { chunkIndex?: number }) => {
      if (cmd === "audio_editor_prepare_source") {
        return Promise.resolve({
          fileId: meta.fileId,
          path: "C:/tmp/271.flac",
          chunkSize: AUDIO_DOWNLOAD_CHUNK_SIZE,
          chunkCount: 6,
          doneChunks: [3],
          complete: false,
        });
      }
      if (cmd === "audio_editor_download_chunk") {
        const idx = args.chunkIndex ?? -1;
        calls.push(idx);
        active++;
        maxActive = Math.max(maxActive, active);
        const d = deferred<unknown>();
        pending.set(idx, d);
        void d.promise.finally(() => {
          active--;
        });
        return d.promise;
      }
      return Promise.reject(new Error(`unexpected ${cmd}`));
    });
    const session = new SourceDownloadSession(meta, {
      invoke: invoke as never,
      getToken: () => Promise.resolve("token-1"),
      sleep: () => Promise.resolve(),
    });
    const run = session.start();
    // Let prepare resolve and first scheduling wave start.
    for (let i = 0; i < 6; i++) await Promise.resolve();
    expect(calls.slice(0, 4)).toEqual([0, 5, 1, 2]);
    expect(maxActive).toBeLessThanOrEqual(4);
    expect(calls).not.toContain(3);
    for (let guard = 0; guard < 20 && !session.isComplete(); guard++) {
      const wave = [...pending.entries()];
      pending.clear();
      for (const [idx, d] of wave) {
        done.add(idx);
        d.resolve({
          chunkIndex: idx,
          doneChunks: [...done].sort((a, b) => a - b),
          complete: done.size === 6,
        });
      }
      for (let i = 0; i < 6; i++) await Promise.resolve();
    }
    await run;
    expect(session.isComplete()).toBe(true);
    expect(session.getDoneChunks()).toEqual([0, 1, 2, 3, 4, 5]);
    expect(maxActive).toBe(4);
  });

  it("refreshes the token once on 401 and retries the chunk", async () => {
    const tokens: string[] = [];
    let attempts = 0;
    const invoke = vi.fn((cmd: string, args: { accessToken?: string }) => {
      if (cmd === "audio_editor_prepare_source") {
        return Promise.resolve({
          fileId: "f",
          path: "p",
          chunkSize: AUDIO_DOWNLOAD_CHUNK_SIZE,
          chunkCount: 1,
          doneChunks: [],
          complete: false,
        });
      }
      if (cmd === "audio_editor_download_chunk") {
        attempts++;
        tokens.push(args.accessToken ?? "");
        if (attempts === 1) {
          return Promise.reject(
            Object.assign(new Error("401"), { code: "unauthorized" }),
          );
        }
        return Promise.resolve({
          chunkIndex: 0,
          doneChunks: [0],
          complete: true,
        });
      }
      return Promise.resolve(null);
    });
    const getToken = vi.fn((force: boolean) =>
      Promise.resolve(force ? "fresh-token" : "stale-token"),
    );
    const smallMeta: SourceMeta = { ...meta, fileId: "f", sizeBytes: 100 };
    const session = new SourceDownloadSession(smallMeta, {
      invoke: invoke as never,
      getToken,
      sleep: () => Promise.resolve(),
    });
    await session.start();
    expect(getToken).toHaveBeenCalledWith(false);
    expect(getToken).toHaveBeenCalledWith(true);
    expect(tokens).toEqual(["stale-token", "fresh-token"]);
    expect(session.isComplete()).toBe(true);
  });

  it("sanitizes leaked source URLs in chunk-failure logs", async () => {
    vi.mocked(captureError).mockClear();
    const invoke = vi.fn((cmd: string) => {
      if (cmd === "audio_editor_prepare_source") {
        return Promise.resolve({
          fileId: "f",
          path: "p",
          chunkSize: AUDIO_DOWNLOAD_CHUNK_SIZE,
          chunkCount: 1,
          doneChunks: [],
          complete: false,
        });
      }
      if (cmd === "audio_editor_download_chunk") {
        return Promise.reject(
          Object.assign(
            new Error("GET https://www.hhpanda.st/x?token=abc123 failed"),
            { code: "network" },
          ),
        );
      }
      return Promise.resolve(null);
    });
    const session = new SourceDownloadSession(
      { ...meta, fileId: "f", sizeBytes: 100 },
      {
        invoke: invoke as never,
        getToken: () => Promise.resolve("tok"),
        sleep: () => Promise.resolve(),
      },
    );
    await session.start();
    expect(session.getFailure()).not.toBeNull();
    const logged = vi
      .mocked(captureError)
      .mock.calls.map((call) => call[0])
      .find((entry) => entry.source === "audioEditorDownload");
    expect(logged?.message ?? "").not.toMatch(/hhpanda|abc123|https?:\/\//i);
    expect(logged?.message ?? "").toContain("video-source-1");
  });

  it("start resolves immediately when prepare reports a complete cached source", async () => {
    const invoke = vi.fn((cmd: string) => {
      if (cmd === "audio_editor_prepare_source") {
        return Promise.resolve({
          fileId: "f",
          path: "p",
          chunkSize: AUDIO_DOWNLOAD_CHUNK_SIZE,
          chunkCount: 2,
          doneChunks: [0, 1],
          complete: true,
        });
      }
      return Promise.reject(new Error(`unexpected ${cmd}`));
    });
    const session = new SourceDownloadSession(
      { ...meta, fileId: "f", sizeBytes: 100 },
      {
        invoke: invoke as never,
        getToken: () => Promise.resolve("tok"),
        sleep: () => Promise.resolve(),
      },
    );
    await expect(session.start()).resolves.toBeUndefined();
    expect(session.isComplete()).toBe(true);
    // A second call also resolves (startPromise is settled).
    await expect(session.start()).resolves.toBeUndefined();
  });

  it("cancels remaining chunks and prioritizes a playhead chunk", async () => {
    const requested: number[] = [];
    const releases: (() => void)[] = [];
    const invoke = vi.fn((cmd: string, args: { chunkIndex?: number }) => {
      if (cmd === "audio_editor_prepare_source") {
        return Promise.resolve({
          fileId: "f",
          path: "p",
          chunkSize: AUDIO_DOWNLOAD_CHUNK_SIZE,
          chunkCount: 6,
          doneChunks: [],
          complete: false,
        });
      }
      if (cmd === "audio_editor_download_chunk") {
        requested.push(args.chunkIndex ?? -1);
        return new Promise((resolve) => {
          releases.push(() => {
            resolve({
              chunkIndex: args.chunkIndex ?? 0,
              doneChunks: [args.chunkIndex ?? 0],
              complete: false,
            });
          });
        });
      }
      return Promise.resolve(null);
    });
    const session = new SourceDownloadSession(meta, {
      invoke: invoke as never,
      getToken: () => Promise.resolve("tok"),
      sleep: () => Promise.resolve(),
    });
    const run = session.start();
    for (let i = 0; i < 6; i++) await Promise.resolve();
    expect(requested.slice(0, 4)).toEqual([0, 5, 1, 2]);
    session.prioritizeChunk(4);
    session.cancel();
    for (const release of releases) release();
    await run;
    expect(session.isComplete()).toBe(false);
    expect(requested).not.toContain(4);
    expect(session.isCancelled()).toBe(true);
  });
});

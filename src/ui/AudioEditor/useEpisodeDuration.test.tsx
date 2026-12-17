// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CachedMetadata } from "../../utils/metadata";
import type { EpisodeDriveFile } from "../../audioEditor/episodeScan";

const getTrackMetadataMock = vi.fn();
const captureErrorMock = vi.fn().mockResolvedValue(undefined);

vi.mock("../../utils/metadata", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../utils/metadata")>();
  return {
    ...actual,
    getTrackMetadata: (...args: unknown[]) =>
      getTrackMetadataMock(...args) as Promise<CachedMetadata>,
  };
});
vi.mock("../../utils/errorLog", () => ({
  captureError: (...args: unknown[]) => captureErrorMock(...args) as unknown,
}));

import {
  clearEpisodeDurationCache,
  useEpisodeDuration,
} from "./useEpisodeDuration";

function makeFile(over: Partial<EpisodeDriveFile> = {}): EpisodeDriveFile {
  return {
    id: "file-271",
    name: "271_source.wav",
    mimeType: "audio/wav",
    sizeBytes: 96000,
    md5: "md5-a",
    ...over,
  };
}

function makeMetadata(over: Partial<CachedMetadata> = {}): CachedMetadata {
  return {
    title: "271",
    artist: "Unknown Artist",
    duration: 754.5,
    durationEstimated: false,
    pictureData: null,
    pictureDataFull: null,
    outcome: "success",
    v: 8,
    ...over,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("useEpisodeDuration", () => {
  beforeEach(() => {
    clearEpisodeDurationCache();
    getTrackMetadataMock.mockReset();
    captureErrorMock.mockClear();
  });

  afterEach(() => {
    cleanup();
  });

  it("starts loading and resolves a real duration through the viewport-priority pipeline", async () => {
    const pending = deferred<CachedMetadata>();
    getTrackMetadataMock.mockReturnValue(pending.promise);
    const file = makeFile();
    const { result } = renderHook(() =>
      useEpisodeDuration({ file, token: "token" }),
    );

    expect(result.current.status).toBe("loading");
    await waitFor(() => {
      expect(getTrackMetadataMock).toHaveBeenCalledTimes(1);
    });
    const args = getTrackMetadataMock.mock.calls[0] as unknown[];
    expect(args[0]).toBe(file.id);
    expect(args[1]).toBe("token");
    expect(args[2]).toBe(file.sizeBytes);
    expect(args[3]).toBe(file.name);
    expect(args[4]).toBeInstanceOf(AbortSignal);
    expect(args[6]).toBe("viewport");

    await act(async () => {
      pending.resolve(makeMetadata());
      await Promise.resolve();
    });
    expect(result.current).toEqual({
      status: "ready",
      duration: 754.5,
      reason: null,
    });
  });

  it.each([
    [
      "placeholder marker",
      makeMetadata({ v: 9, duration: 0, durationEstimated: true }),
      "error",
    ],
    ["parse_error outcome", makeMetadata({ outcome: "parse_error" }), "error"],
    ["unsupported outcome", makeMetadata({ outcome: "unsupported" }), "error"],
    [
      "estimated duration",
      makeMetadata({ duration: 12.3, durationEstimated: true }),
      "no_duration",
    ],
    ["zero duration", makeMetadata({ duration: 0 }), "no_duration"],
  ])(
    "turns %s into an error state without exposing a fake number",
    async (_label, metadata, reason) => {
      getTrackMetadataMock.mockResolvedValue(metadata);
      const { result } = renderHook(() =>
        useEpisodeDuration({ file: makeFile(), token: "token" }),
      );
      await waitFor(() => {
        expect(result.current.status).toBe("error");
      });
      expect(result.current).toEqual({
        status: "error",
        duration: null,
        reason,
      });
    },
  );

  it("ignores a cancelled metadata outcome silently", async () => {
    getTrackMetadataMock.mockResolvedValue(
      makeMetadata({ outcome: "cancelled", v: 9, duration: 0 }),
    );
    const { result } = renderHook(() =>
      useEpisodeDuration({ file: makeFile(), token: "token" }),
    );
    await waitFor(() => {
      expect(getTrackMetadataMock).toHaveBeenCalledTimes(1);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.status).toBe("loading");
    expect(captureErrorMock).not.toHaveBeenCalled();
  });

  it("caches by file id + md5 and refetches when md5 changes", async () => {
    getTrackMetadataMock.mockResolvedValue(makeMetadata({ duration: 60 }));
    const file = makeFile();
    const first = renderHook(() =>
      useEpisodeDuration({ file, token: "token" }),
    );
    await waitFor(() => {
      expect(first.result.current.status).toBe("ready");
    });
    expect(getTrackMetadataMock).toHaveBeenCalledTimes(1);
    first.unmount();

    const second = renderHook(() =>
      useEpisodeDuration({ file, token: "token" }),
    );
    expect(second.result.current).toEqual({
      status: "ready",
      duration: 60,
      reason: null,
    });
    expect(getTrackMetadataMock).toHaveBeenCalledTimes(1);

    const changed = makeFile({ md5: "md5-b" });
    getTrackMetadataMock.mockResolvedValue(makeMetadata({ duration: 90 }));
    second.rerender();
    const third = renderHook(() =>
      useEpisodeDuration({ file: changed, token: "token" }),
    );
    await waitFor(() => {
      expect(getTrackMetadataMock).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(third.result.current.duration).toBe(90);
    });
  });

  it("aborts the in-flight read on unmount", async () => {
    const pending = deferred<CachedMetadata>();
    getTrackMetadataMock.mockReturnValue(pending.promise);
    const { unmount } = renderHook(() =>
      useEpisodeDuration({ file: makeFile(), token: "token" }),
    );
    await waitFor(() => {
      expect(getTrackMetadataMock).toHaveBeenCalledTimes(1);
    });
    const signal = getTrackMetadataMock.mock.calls[0]?.[4] as AbortSignal;
    expect(signal.aborted).toBe(false);
    unmount();
    expect(signal.aborted).toBe(true);
  });

  it("drops a stale response after the file changes (folder switch)", async () => {
    const first = deferred<CachedMetadata>();
    const second = deferred<CachedMetadata>();
    getTrackMetadataMock.mockImplementation((fileId: string) =>
      fileId === "file-old" ? first.promise : second.promise,
    );
    const { result, rerender } = renderHook(
      ({ file }: { file: EpisodeDriveFile }) =>
        useEpisodeDuration({ file, token: "token" }),
      { initialProps: { file: makeFile({ id: "file-old", md5: "old" }) } },
    );
    await waitFor(() => {
      expect(getTrackMetadataMock).toHaveBeenCalledTimes(1);
    });

    rerender({ file: makeFile({ id: "file-new", md5: "new" }) });
    await waitFor(() => {
      expect(getTrackMetadataMock).toHaveBeenCalledTimes(2);
    });
    const oldSignal = getTrackMetadataMock.mock.calls[0]?.[4] as AbortSignal;
    expect(oldSignal.aborted).toBe(true);

    // The old folder's response arrives after the switch: it must not win.
    await act(async () => {
      first.resolve(makeMetadata({ duration: 999 }));
      await Promise.resolve();
    });
    expect(result.current.status).toBe("loading");

    await act(async () => {
      second.resolve(makeMetadata({ duration: 42 }));
      await Promise.resolve();
    });
    expect(result.current).toEqual({
      status: "ready",
      duration: 42,
      reason: null,
    });
  });

  it("surfaces a network failure as an error state and logs it", async () => {
    getTrackMetadataMock.mockRejectedValue(new Error("boom"));
    const { result } = renderHook(() =>
      useEpisodeDuration({ file: makeFile(), token: "token" }),
    );
    await waitFor(() => {
      expect(result.current.status).toBe("error");
    });
    expect(result.current).toEqual({
      status: "error",
      duration: null,
      reason: "error",
    });
    expect(captureErrorMock).toHaveBeenCalledTimes(1);
  });
});

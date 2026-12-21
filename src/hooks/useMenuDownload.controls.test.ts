// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MouseEvent } from "react";
import { useMenuDownload, type FileDownloadResult } from "./useMenuDownload";
import type { FileDownloadProgressEvent } from "../utils/fileDownload";
import { mockedInvoke, mockedGetValidToken, mockedFetchWithAuth, mockedGetEffectiveDownloadPath, mockedGetCustomDownloadPath, mockedJoin, mockedOpen, t, makeTrack, metadataResponse, runDownload, flushChain } from "./useMenuDownload.testUtils";

const { MockChannel } = vi.hoisted(() => {
  class MockChannel {
    static instances: MockChannel[] = [];
    onmessage: (event: FileDownloadProgressEvent) => void;
    constructor(onmessage: (event: FileDownloadProgressEvent) => void) {
      this.onmessage = onmessage;
      MockChannel.instances.push(this);
    }
  }
  return { MockChannel };
});

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
  Channel: MockChannel,
}));

vi.mock("@tauri-apps/api/path", () => ({
  join: vi.fn(),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: vi.fn(),
  save: vi.fn(),
}));

vi.mock("../utils/apiClient", () => ({
  getValidToken: vi.fn(),
  fetchWithAuth: vi.fn(),
}));

vi.mock("../utils/downloadPath", () => ({
  getEffectiveDownloadPath: vi.fn(),
  getCustomDownloadPath: vi.fn(),
}));

// Minimal TFunction backed by the real en resources: the hook no longer
// passes fallbacks to t(), so a real resource lookup keeps the asserted
// UI strings in sync with the shipped copy.
function startCall(): {
  request: Record<string, unknown>;
  channel: InstanceType<typeof MockChannel>;
} {
  const call = mockedInvoke.mock.calls.find(
    (c) => c[0] === "start_file_download",
  );
  expect(call).toBeDefined();
  if (!call) throw new Error("expected a start_file_download invoke call");
  const args = call[1] as {
    request: Record<string, unknown>;
    onProgress: InstanceType<typeof MockChannel>;
  };
  return { request: args.request, channel: args.onProgress };
}

// The hook awaits a chain (token -> metadata -> free space -> join ->
// start) before the Rust command is invoked; one microtask tick is not
// enough to drain it. Drain generously inside act.
beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  MockChannel.instances = [];
  mockedGetValidToken.mockResolvedValue("test-token");
  mockedFetchWithAuth.mockResolvedValue(metadataResponse());
  mockedGetEffectiveDownloadPath.mockResolvedValue("C:\\Downloads");
  mockedGetCustomDownloadPath.mockReturnValue(null);
  mockedOpen.mockResolvedValue("C:\\Music");
  // Windows-style separator, matching the pre-upgrade behavior the existing
  // assertions were written against.
  mockedJoin.mockImplementation((dir: string, file: string) =>
    Promise.resolve(`${dir}\\${file}`),
  );
  mockedInvoke.mockImplementation((cmd: string) => {
    if (cmd === "file_download_free_space")
      return Promise.resolve(1_000_000_000);
    if (cmd === "start_file_download") {
      return Promise.resolve({
        path: "C:\\Downloads\\Test Song - Test Artist.mp3",
        size: 12345,
        resumed: false,
      });
    }
    return Promise.resolve(undefined);
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("useMenuDownload cancel / pause / resume", () => {
  it("cancels the in-flight download through cancel_file_download with the same id", async () => {
    let rejectStart!: (err: Error) => void;
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "file_download_free_space")
        return Promise.resolve(1_000_000_000);
      if (cmd === "start_file_download") {
        return new Promise<FileDownloadResult>((_resolve, reject) => {
          rejectStart = reject;
        });
      }
      return Promise.resolve(undefined);
    });
    const { result } = renderHook(() => useMenuDownload(t));
    act(() => {
      result.current.handleDownloadClick(
        { stopPropagation: () => {} } as unknown as MouseEvent,
        makeTrack(),
        () => {},
      );
    });
    let pending: Promise<void> = Promise.resolve();
    act(() => {
      pending = result.current.executeDownload();
    });
    await flushChain();

    const { request } = startCall();
    await act(async () => {
      await result.current.cancelDownload();
    });

    const cancelCall = mockedInvoke.mock.calls.find(
      (c) => c[0] === "cancel_file_download",
    );
    expect(cancelCall?.[1]).toEqual({ downloadId: request.downloadId });

    // The Rust command then rejects with cancelled; the hook stays silent.
    await act(async () => {
      rejectStart(new Error("cancelled: the download was cancelled"));
      await pending;
    });
    expect(result.current.downloadMessage).toBeNull();
  });

  it("pauses and resumes through the matching commands", async () => {
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "file_download_free_space")
        return Promise.resolve(1_000_000_000);
      if (cmd === "start_file_download") {
        return new Promise(() => {});
      }
      return Promise.resolve(true);
    });
    const { result } = renderHook(() => useMenuDownload(t));
    act(() => {
      result.current.handleDownloadClick(
        { stopPropagation: () => {} } as unknown as MouseEvent,
        makeTrack(),
        () => {},
      );
    });
    act(() => {
      void result.current.executeDownload();
    });
    await flushChain();

    const { request } = startCall();
    await act(async () => {
      await result.current.pauseDownload();
    });
    expect(mockedInvoke.mock.calls).toContainEqual([
      "pause_file_download",
      { downloadId: request.downloadId },
    ]);
    expect(result.current.downloadPaused).toBe(true);

    await act(async () => {
      await result.current.resumeDownload();
    });
    expect(mockedInvoke.mock.calls).toContainEqual([
      "resume_file_download",
      { downloadId: request.downloadId },
    ]);
    expect(result.current.downloadPaused).toBe(false);
  });

  it("cancels the in-flight download when the component unmounts", async () => {
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "file_download_free_space")
        return Promise.resolve(1_000_000_000);
      if (cmd === "start_file_download") {
        return new Promise(() => {});
      }
      return Promise.resolve(undefined);
    });
    const { result, unmount } = renderHook(() => useMenuDownload(t));
    act(() => {
      result.current.handleDownloadClick(
        { stopPropagation: () => {} } as unknown as MouseEvent,
        makeTrack(),
        () => {},
      );
    });
    act(() => {
      void result.current.executeDownload();
    });
    await flushChain();

    const { request } = startCall();
    unmount();

    expect(mockedInvoke.mock.calls).toContainEqual([
      "cancel_file_download",
      { downloadId: request.downloadId },
    ]);
  });
});

describe("useMenuDownload double-click race guard", () => {
  it("invokes start_file_download exactly once when Confirm fires twice in the same tick", async () => {
    const { result } = renderHook(() => useMenuDownload(t));
    act(() => {
      result.current.handleDownloadClick(
        { stopPropagation: () => {} } as unknown as MouseEvent,
        makeTrack(),
        () => {},
      );
    });

    // Keep the first download in flight so the second synchronous call hits
    // the busy-guard while the start has not resolved yet (real double-click:
    // both clicks land before React re-renders).
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "file_download_free_space")
        return Promise.resolve(1_000_000_000);
      if (cmd === "start_file_download") {
        return new Promise(() => {});
      }
      return Promise.resolve(undefined);
    });

    const calls: Array<Promise<void>> = [];
    act(() => {
      calls.push(result.current.executeDownload());
      calls.push(result.current.executeDownload());
    });

    // Flush microtasks so both invocations reach their invoke call.
    await act(async () => {});

    expect(
      mockedInvoke.mock.calls.filter((c) => c[0] === "start_file_download"),
    ).toHaveLength(1);
    void calls;
  });

  it("allows a new download after the previous one finishes", async () => {
    await runDownload();
    expect(
      mockedInvoke.mock.calls.filter((c) => c[0] === "start_file_download"),
    ).toHaveLength(1);

    await runDownload(makeTrack({ id: "file-456", title: "Second Song" }));

    expect(
      mockedInvoke.mock.calls.filter((c) => c[0] === "start_file_download"),
    ).toHaveLength(2);
  });
});

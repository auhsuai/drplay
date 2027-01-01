// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MouseEvent } from "react";
import { useMenuDownload } from "./useMenuDownload";
import type { FileDownloadProgressEvent } from "../utils/fileDownload";
import {
  mockedInvoke,
  mockedGetValidToken,
  mockedFetchWithAuth,
  mockedGetEffectiveDownloadPath,
  mockedGetCustomDownloadPath,
  mockedJoin,
  mockedOpen,
  t,
  makeTrack,
  metadataResponse,
  runDownload,
  flushChain,
} from "./useMenuDownload.testUtils";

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

describe("useMenuDownload starts a Rust streaming download", () => {
  it("invokes start_file_download with the metadata size/md5 and the joined save path", async () => {
    await runDownload();

    const { request } = startCall();
    expect(request).toMatchObject({
      fileId: "file-123",
      destPath: "C:\\Downloads\\Test Song - Test Artist.mp3",
      token: "test-token",
      expectedSize: 12345,
      md5: "abc123",
    });
    expect(typeof request.downloadId).toBe("string");
    expect(request.downloadId).not.toBe("");
  });

  it("keeps the Drive default filename even when the track has a parent folder", async () => {
    await runDownload(
      makeTrack({ parentName: "Album", showTitle: "Show Title" }),
    );

    expect(startCall().request.destPath).toBe(
      "C:\\Downloads\\Test Song - Test Artist.mp3",
    );
  });

  it("passes the track's resourceKey to metadata and start_file_download", async () => {
    await runDownload(makeTrack({ resourceKey: "rk-1" }));

    const metadataInit = mockedFetchWithAuth.mock.calls[0]?.[1] as
      RequestInit | undefined;
    expect(
      new Headers(metadataInit?.headers).get("X-Goog-Drive-Resource-Keys"),
    ).toBe("file-123/rk-1");
    const { request } = startCall();
    expect(request.resourceKey).toBe("rk-1");
  });

  it("omits resourceKey from start_file_download when the track has none", async () => {
    await runDownload();

    const { request } = startCall();
    expect("resourceKey" in request).toBe(false);
  });

  it('shows the real save location ("Saved to:") after a successful download', async () => {
    const result = await runDownload();

    expect(result.current.downloadMessage).toContain(
      "Saved to: C:\\Downloads\\Test Song - Test Artist.mp3",
    );
    expect(result.current.downloadMessageKind).toBe("success");
  });

  it("reports Channel progress into downloadProgress state", async () => {
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "file_download_free_space")
        return Promise.resolve(1_000_000_000);
      if (cmd === "start_file_download") {
        // Keep the download in flight so the test can drive progress
        // through the captured Channel before it resolves.
        return new Promise(() => {});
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

    const channel = MockChannel.instances[0];
    expect(channel).toBeDefined();
    act(() => {
      channel?.onmessage({
        stage: "downloading",
        downloadId: "dl-1",
        downloaded: 6172,
        total: 12345,
        percent: 50,
        speedBytesPerSec: 1024,
        paused: false,
      });
    });
    expect(result.current.downloadProgress).toMatchObject({
      downloaded: 6172,
      total: 12345,
      percent: 50,
      speedBytesPerSec: 1024,
      stage: "downloading",
      paused: false,
    });

    void pending;
  });
});

describe("useMenuDownload custom download path", () => {
  it("extends the fs scope via register_download_path BEFORE starting when a custom path is set", async () => {
    mockedGetCustomDownloadPath.mockReturnValue("C:\\Music");
    mockedGetEffectiveDownloadPath.mockResolvedValue("C:\\Music");

    await runDownload();

    const registerIdx = mockedInvoke.mock.calls.findIndex(
      (c) => c[0] === "register_download_path",
    );
    const startIdx = mockedInvoke.mock.calls.findIndex(
      (c) => c[0] === "start_file_download",
    );
    expect(registerIdx).toBeGreaterThanOrEqual(0);
    expect(startIdx).toBeGreaterThan(registerIdx);
    expect(mockedInvoke.mock.calls[registerIdx]).toEqual([
      "register_download_path",
      { path: "C:\\Music" },
    ]);
    expect(startCall().request.destPath).toBe(
      "C:\\Music\\Test Song - Test Artist.mp3",
    );
  });

  it("registers the default download dir too, so the Rust root cannot go stale", async () => {
    await runDownload();

    const registerCall = mockedInvoke.mock.calls.find(
      (c) => c[0] === "register_download_path",
    );
    expect(registerCall).toEqual([
      "register_download_path",
      { path: "C:\\Downloads" },
    ]);
    expect(
      mockedInvoke.mock.calls.some((c) => c[0] === "start_file_download"),
    ).toBe(true);
  });

  it("still starts the download when register_download_path fails (scope extend must not block the flow)", async () => {
    mockedGetCustomDownloadPath.mockReturnValue("C:\\Music");
    mockedGetEffectiveDownloadPath.mockResolvedValue("C:\\Music");
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "register_download_path") {
        return Promise.reject(new Error("scope denied"));
      }
      if (cmd === "file_download_free_space")
        return Promise.resolve(1_000_000_000);
      if (cmd === "start_file_download") {
        return Promise.resolve({
          path: "C:\\Music\\Test Song - Test Artist.mp3",
          size: 12345,
          resumed: false,
        });
      }
      return Promise.resolve(undefined);
    });

    const result = await runDownload();

    expect(result.current.downloadMessage).toContain("Saved to:");
  });
});

describe("useMenuDownload save path building", () => {
  it("builds the save path via join() with the platform separator (POSIX regression: no literal backslash)", async () => {
    mockedJoin.mockImplementation((dir: string, file: string) =>
      Promise.resolve(`${dir}/${file}`),
    );
    mockedGetEffectiveDownloadPath.mockResolvedValue("/home/user/Music");

    await runDownload();

    expect(mockedJoin).toHaveBeenCalledWith(
      "/home/user/Music",
      "Test Song - Test Artist.mp3",
    );
    expect(startCall().request.destPath).toBe(
      "/home/user/Music/Test Song - Test Artist.mp3",
    );
  });
});

// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileDownloadProgressEvent } from "../utils/fileDownload";
import {
  mockedInvoke,
  mockedGetValidToken,
  mockedFetchWithAuth,
  mockedGetEffectiveDownloadPath,
  mockedGetCustomDownloadPath,
  mockedJoin,
  mockedOpen,
  makeTrack,
  metadataResponse,
  runDownload,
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

vi.mock("../utils/errorLog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../utils/errorLog")>();
  return { ...actual, captureError: vi.fn().mockResolvedValue(undefined) };
});
import { captureError } from "../utils/errorLog";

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

describe("useMenuDownload error handling", () => {
  it("shows the network message and does not start when the Rust command fails with network", async () => {
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "file_download_free_space")
        return Promise.resolve(1_000_000_000);
      if (cmd === "start_file_download") {
        return Promise.reject(new Error("network: a network error occurred"));
      }
      return Promise.resolve(undefined);
    });

    const result = await runDownload();

    expect(result.current.downloadMessage).toContain(
      "Couldn't download the file. Check your connection and try again.",
    );
  });

  it("shows the not-found message when the metadata read says the file is gone", async () => {
    mockedFetchWithAuth.mockResolvedValue({
      ok: false,
      status: 404,
    } as unknown as Response);

    const result = await runDownload();

    expect(result.current.downloadMessage).toContain(
      "This file is no longer available on Google Drive.",
    );
    expect(
      mockedInvoke.mock.calls.some((c) => c[0] === "start_file_download"),
    ).toBe(false);
  });

  it("refuses to start when the destination has too little free space", async () => {
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "file_download_free_space") return Promise.resolve(10);
      return Promise.resolve(undefined);
    });

    const result = await runDownload();

    expect(result.current.downloadMessage).toContain(
      "Not enough free space to save this file.",
    );
    // The no_space failure must render the red "!" toast, never the
    // green check: the kind is what DownloadToast's icon reads.
    expect(result.current.downloadMessageKind).toBe("error");
    expect(
      mockedInvoke.mock.calls.some((c) => c[0] === "start_file_download"),
    ).toBe(false);
  });

  it("shows the timeout message on an idle-timeout failure", async () => {
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "file_download_free_space")
        return Promise.resolve(1_000_000_000);
      if (cmd === "start_file_download") {
        return Promise.reject(new Error("idle_timeout: the download stalled"));
      }
      return Promise.resolve(undefined);
    });

    const result = await runDownload();

    expect(result.current.downloadMessage).toContain(
      "The download stalled and timed out.",
    );
  });

  it("shows the checksum message on a verification failure", async () => {
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "file_download_free_space")
        return Promise.resolve(1_000_000_000);
      if (cmd === "start_file_download") {
        return Promise.reject(
          new Error("checksum_mismatch: the download does not match"),
        );
      }
      return Promise.resolve(undefined);
    });

    const result = await runDownload();

    expect(result.current.downloadMessage).toContain(
      "doesn't match the one on Google Drive",
    );
  });

  it("shows the token message when there is no valid token", async () => {
    mockedGetValidToken.mockResolvedValue(null);

    const result = await runDownload();

    expect(result.current.downloadMessage).toContain(
      "Couldn't refresh your Google sign-in.",
    );
    expect(
      mockedInvoke.mock.calls.some((c) => c[0] === "start_file_download"),
    ).toBe(false);
  });

  it("does not surface a failure message when the download is cancelled", async () => {
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "file_download_free_space")
        return Promise.resolve(1_000_000_000);
      if (cmd === "start_file_download") {
        return Promise.reject(
          new Error("cancelled: the download was cancelled"),
        );
      }
      return Promise.resolve(undefined);
    });

    const result = await runDownload();

    expect(result.current.downloadMessage).toBeNull();
  });

  it("still starts when the metadata read fails transiently (falls back to Content-Length)", async () => {
    mockedFetchWithAuth.mockRejectedValue(new Error("network down"));

    const result = await runDownload();

    const { request } = startCall();
    expect(request.expectedSize).toBeNull();
    expect(request.md5).toBeNull();
    expect(result.current.downloadMessage).toContain("Saved to:");
  });

  it("sanitizes leaked source URLs in captured download errors", async () => {
    vi.mocked(captureError).mockClear();
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "file_download_free_space")
        return Promise.resolve(1_000_000_000);
      if (cmd === "start_file_download") {
        return Promise.reject(
          new Error(
            "network: GET https://www.hhpanda.st/x?token=abc123 failed",
          ),
        );
      }
      return Promise.resolve(undefined);
    });

    const result = await runDownload();

    expect(result.current.downloadMessage ?? "").not.toMatch(
      /hhpanda|token=abc123|https?:\/\//i,
    );
    const logged = vi
      .mocked(captureError)
      .mock.calls.map((call) => call[0])
      .find((entry) => entry.source === "useMenuDownload");
    expect(logged?.message ?? "").not.toMatch(/hhpanda|abc123|https?:\/\//i);
    expect(logged?.message ?? "").toContain("video-source-1");
  });
});

describe("useMenuDownload filename sanitization", () => {
  it("sanitizes invalid filename characters in the save path", async () => {
    await runDownload(makeTrack({ title: "A/B:C*", artist: "D?E|F" }));

    expect(startCall().request.destPath).toBe(
      "C:\\Downloads\\A_B_C_ - D_E_F.mp3",
    );
  });

  it("trims whitespace-only title/artist to the separator-only name (never an empty write target)", async () => {
    await runDownload(makeTrack({ title: "   ", artist: "  " }));

    expect(startCall().request.destPath).toBe("C:\\Downloads\\-.mp3");
  });
});

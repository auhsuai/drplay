// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import type { TFunction } from "i18next";
import {
  classifyDownloadError,
  downloadErrorMessage,
  fetchDriveFileMetadata,
  fetchMetadataBestEffort,
  toDownloadProgressState,
  type FileDownloadProgressEvent,
} from "./fileDownload";
import { fetchWithAuth } from "./apiClient";
import en from "../locales/en/translation.json";
import viLocale from "../locales/vi/translation.json";

vi.mock("./apiClient", () => ({
  fetchWithAuth: vi.fn(),
}));

vi.mock("./errorLog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./errorLog")>();
  return { ...actual, captureError: vi.fn().mockResolvedValue(undefined) };
});

import { captureError } from "./errorLog";

const mockedFetchWithAuth = vi.mocked(fetchWithAuth);

// Minimal TFunction backed by the key itself: the message mapping is
// asserted by key, not by copy (copy lives in the locale files).
const t = ((key: string) => key) as unknown as TFunction;

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("classifyDownloadError", () => {
  it.each([
    ["network: a network error occurred", "network"],
    ["http_status: the server answered with HTTP 500", "network"],
    ["idle_timeout: the download stalled", "timeout"],
    ["file_missing: the file is no longer available", "not_found"],
    ["forbidden: this account may not download", "forbidden"],
    ["rate_limited: Google Drive is rate limiting", "rate_limited"],
    ["unauthorized: the Google sign-in expired", "unauthorized"],
    ["auth_refresh: refreshing the Google sign-in failed", "unauthorized"],
    ["insufficient_space: not enough free space", "no_space"],
    ["checksum_mismatch: the download does not match", "checksum"],
    ["size_mismatch: the downloaded size differs", "size"],
    ["io: writing the download failed", "save"],
    ["publish_failed: the finished file could not be moved", "save"],
    [
      "invalid_path: the destination folder is outside the download folder",
      "destination",
    ],
    ["cancelled: the download was cancelled", "cancelled"],
    [
      "already_in_progress: a download is already running",
      "already_in_progress",
    ],
    [
      "already_exists: a file already exists at the destination",
      "already_exists",
    ],
    ["something entirely different", "unknown"],
    ["", "unknown"],
  ] as const)("maps %j to %j", (message, expected) => {
    expect(classifyDownloadError(message)).toBe(expected);
  });

  it("accepts an Error object", () => {
    expect(classifyDownloadError(new Error("file_missing: gone"))).toBe(
      "not_found",
    );
  });

  it.each([
    [{ code: "flood_wait" }, "telegram_limited"],
    [{ code: "premium_flood_wait", retryAfterSecs: 10 }, "telegram_limited"],
    [{ code: "waiting" }, "telegram_limited"],
    [{ code: "not_configured" }, "telegram_unavailable"],
    [{ code: "file_not_found" }, "telegram_not_found"],
    [{ code: "invalid_peer" }, "telegram_failed"],
    [{ code: "invalid_request" }, "telegram_failed"],
    [{ code: "file_reference_error" }, "telegram_failed"],
    [{ code: "file_reference_expired" }, "telegram_failed"],
    [{ code: "cdn_redirect" }, "telegram_failed"],
    [{ code: "cdn_verify_failed" }, "telegram_failed"],
    [{ code: "transfer_failed" }, "telegram_failed"],
    [{ code: "cache_error" }, "telegram_failed"],
    [{ code: "scheduler_error" }, "telegram_failed"],
    [{ code: "unknown_download" }, "telegram_failed"],
    [{ code: "server_error" }, "telegram_failed"],
    [{ code: "io_error" }, "save"],
    [{ code: "invalid_path" }, "destination"],
    [{ code: "insufficient_space" }, "no_space"],
    [{ code: "already_exists" }, "already_exists"],
    [{ code: "size_mismatch" }, "size"],
    [{ code: "checksum_mismatch" }, "checksum"],
    [{ code: "cancelled" }, "cancelled"],
  ] as const)("maps Telegram error payload %j to %j", (payload, expected) => {
    expect(classifyDownloadError(payload)).toBe(expected);
  });
});

describe("downloadErrorMessage", () => {
  it.each([
    ["network", "menu.download_failed_network"],
    ["timeout", "menu.download_failed_timeout"],
    ["not_found", "menu.download_failed_not_found"],
    ["forbidden", "menu.download_failed_forbidden"],
    ["rate_limited", "menu.download_failed_rate_limited"],
    ["unauthorized", "menu.download_failed_token"],
    ["no_space", "menu.download_failed_no_space"],
    ["checksum", "menu.download_failed_checksum"],
    ["size", "menu.download_failed_size"],
    ["destination", "menu.download_failed_invalid_path"],
    ["save", "menu.download_failed_save"],
    ["already_exists", "menu.download_failed_exists"],
    ["telegram_limited", "menu.download_failed_telegram_limited"],
    ["telegram_not_found", "menu.download_failed_telegram_not_found"],
    ["telegram_unavailable", "menu.download_failed_telegram_unavailable"],
    ["telegram_failed", "menu.download_failed_telegram_failed"],
    ["unknown", "menu.download_failed"],
  ] as const)("kind %j renders key %j", (kind, key) => {
    expect(downloadErrorMessage(kind, t)).toBe(key);
  });

  it("cancelled is silent (no message)", () => {
    expect(downloadErrorMessage("cancelled", t)).toBeNull();
  });

  it("resolves the destination message in both en and vi locales", () => {
    for (const locale of [en, viLocale]) {
      const message = locale.menu.download_failed_invalid_path;
      expect(typeof message).toBe("string");
      expect(message.length).toBeGreaterThan(0);
      expect(message).not.toContain("\uFFFD");
      expect(message).not.toContain("invalid_path");
    }
  });
});

describe("toDownloadProgressState", () => {
  it("passes downloading events through, deriving nothing new", () => {
    const event: FileDownloadProgressEvent = {
      stage: "downloading",
      downloadId: "d1",
      downloaded: 50,
      total: 100,
      percent: 50,
      speedBytesPerSec: 1024,
      paused: false,
    };
    expect(toDownloadProgressState(event)).toEqual({
      downloaded: 50,
      total: 100,
      percent: 50,
      speedBytesPerSec: 1024,
      stage: "downloading",
      paused: false,
    });
  });

  it("derives the percent for the verifying stage from downloaded/total", () => {
    const event: FileDownloadProgressEvent = {
      stage: "verifying",
      downloadId: "d1",
      downloaded: 100,
      total: 100,
    };
    const state = toDownloadProgressState(event);
    expect(state.stage).toBe("verifying");
    expect(state.percent).toBe(100);
    expect(state.paused).toBe(false);
  });

  it("leaves percent undefined when the verifying total is unknown", () => {
    const event: FileDownloadProgressEvent = {
      stage: "verifying",
      downloadId: "d1",
      downloaded: 42,
    };
    expect(toDownloadProgressState(event).percent).toBeUndefined();
  });
});

describe("fetchDriveFileMetadata", () => {
  it("parses size as a number and keeps the md5", async () => {
    mockedFetchWithAuth.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ size: "12345", md5Checksum: "abc123" }),
    } as unknown as Response);

    const meta = await fetchDriveFileMetadata("file-1");
    expect(meta).toEqual({
      size: 12345,
      md5Checksum: "abc123",
      mimeType: undefined,
      canDownload: undefined,
    });
    expect(mockedFetchWithAuth).toHaveBeenCalledWith(
      expect.stringContaining(
        "files/file-1?fields=size,md5Checksum,mimeType,capabilities/canDownload",
      ),
      expect.anything(),
    );
  });

  it("parses mimeType and canDownload when Drive sends them", async () => {
    mockedFetchWithAuth.mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          size: "99",
          mimeType: "application/pdf",
          capabilities: { canDownload: false },
        }),
    } as unknown as Response);

    const meta = await fetchDriveFileMetadata("file-1");
    expect(meta).toEqual({
      size: 99,
      md5Checksum: undefined,
      mimeType: "application/pdf",
      canDownload: false,
    });
  });

  it("tolerates a file without an md5 (Docs native, folders)", async () => {
    mockedFetchWithAuth.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ size: "10" }),
    } as unknown as Response);

    const meta = await fetchDriveFileMetadata("file-1");
    expect(meta).toEqual({
      size: 10,
      md5Checksum: undefined,
      mimeType: undefined,
      canDownload: undefined,
    });
  });

  it("throws with the status on a non-OK response", async () => {
    mockedFetchWithAuth.mockResolvedValue({
      ok: false,
      status: 404,
    } as unknown as Response);

    await expect(fetchDriveFileMetadata("file-1")).rejects.toMatchObject({
      status: 404,
    });
  });

  it("sends X-Goog-Drive-Resource-Keys on files.get when a resourceKey is given", async () => {
    mockedFetchWithAuth.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ size: "10" }),
    } as unknown as Response);

    await fetchDriveFileMetadata("shared-1", undefined, "rk-1");

    expect(mockedFetchWithAuth).toHaveBeenCalledWith(
      expect.stringContaining("files/shared-1?fields="),
      expect.objectContaining({
        headers: { "X-Goog-Drive-Resource-Keys": "shared-1/rk-1" },
      }),
    );
  });

  it("does not add the resource-key header when resourceKey is absent or blank", async () => {
    mockedFetchWithAuth.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ size: "10" }),
    } as unknown as Response);

    await fetchDriveFileMetadata("plain-1");
    await fetchDriveFileMetadata("plain-1", undefined, "  ");

    for (const call of mockedFetchWithAuth.mock.calls) {
      const init = call[1] as RequestInit | undefined;
      expect(new Headers(init?.headers).has("X-Goog-Drive-Resource-Keys")).toBe(
        false,
      );
    }
  });
});

describe("fetchMetadataBestEffort", () => {
  it("reports fileGone on 404 and does not throw", async () => {
    mockedFetchWithAuth.mockResolvedValue({
      ok: false,
      status: 404,
    } as unknown as Response);

    await expect(fetchMetadataBestEffort("file-1")).resolves.toEqual({
      metadata: {},
      fileGone: true,
    });
  });

  it("degrades to empty metadata on a transient failure", async () => {
    mockedFetchWithAuth.mockRejectedValue(new Error("network down"));

    await expect(fetchMetadataBestEffort("file-1")).resolves.toEqual({
      metadata: {},
      fileGone: false,
    });
  });

  it("sanitizes leaked source URLs in the transient-failure log", async () => {
    mockedFetchWithAuth.mockRejectedValue(
      new Error("network down at https://www.hhpanda.st/x?token=abc123"),
    );

    await fetchMetadataBestEffort("file-1");

    const calls = vi.mocked(captureError).mock.calls;
    const logged = calls[calls.length - 1]?.[0];
    expect(logged?.message ?? "").not.toMatch(/hhpanda|abc123|https?:\/\//i);
    expect(logged?.message ?? "").toContain("video-source-1");
  });
});

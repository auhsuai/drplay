import { describe, expect, it, vi } from "vitest";
import type { ExportArtifact } from "./native";
import type { UploadConflictEntry } from "../utils/uploadConflictRules";
import type {
  UploadProgressEvent,
  UploadResultEvent,
} from "../utils/uploadJobTypes";
import {
  EXPORT_UPLOAD_CHUNK_SIZE,
  exportArtifactToDrive,
  ExportFlowError,
  type ExportUploadDeps,
  type ExportUploadRequest,
} from "./exportFlow";

function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("expected value to be defined");
  return value;
}

function codedError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

type UploadFn = (
  request: ExportUploadRequest,
  onEvent: (event: UploadProgressEvent) => void,
) => Promise<UploadResultEvent>;

function artifact(patch: Partial<ExportArtifact> = {}): ExportArtifact {
  return {
    path: "C:/cache/exports/export-1.wav",
    format: "wav",
    channels: 2,
    sampleRate: 48000,
    bitDepth: 24,
    bitrateKbps: 2304,
    durationFrames: 48000,
    decodedFrames: 48000,
    peak: 0.5,
    clippedSamples: 0,
    sizeBytes: 1000,
    md5: "abc123",
    ...patch,
  };
}

function driveFile(
  patch: Partial<UploadConflictEntry> = {},
): UploadConflictEntry {
  return {
    id: "existing-1",
    name: "ok_271.wav",
    mimeType: "audio/wav",
    size: 1000,
    md5Checksum: "abc123",
    ...patch,
  };
}

function deps(patch: Partial<ExportUploadDeps> = {}): ExportUploadDeps {
  return {
    getToken: vi.fn().mockResolvedValue("tok"),
    listChildren: vi.fn().mockResolvedValue([]),
    getConflictMode: vi.fn().mockReturnValue("ask"),
    askConflict: vi.fn().mockResolvedValue("skip"),
    upload: vi.fn<UploadFn>().mockResolvedValue({
      fileId: "new-1",
      name: "ok_271.wav",
      size: 1000,
      md5Checksum: "abc123",
    }),
    sleep: vi.fn().mockResolvedValue(undefined),
    newUploadId: () => "upload-1",
    newBatchId: () => "batch-1",
    ...patch,
  };
}

const input = {
  artifact: artifact(),
  fileName: "ok_271.wav",
  parentId: "folder-out",
};

describe("export artifact upload to Drive", () => {
  it("uploads resumable 8 MiB chunks and confirms Drive size/md5", async () => {
    const upload = vi.fn<UploadFn>().mockResolvedValue({
      fileId: "new-1",
      name: "ok_271.wav",
      size: 1000,
      md5Checksum: "abc123",
    });
    const listChildren = vi.fn().mockResolvedValue([]);
    const askConflict = vi.fn().mockResolvedValue("skip");
    const d = deps({ upload, listChildren, askConflict });
    const outcome = await exportArtifactToDrive(input, d);
    expect(outcome).toEqual({
      status: "uploaded",
      fileId: "new-1",
      name: "ok_271.wav",
      sizeBytes: 1000,
      md5: "abc123",
    });
    expect(upload).toHaveBeenCalledTimes(1);
    const request = must(upload.mock.calls[0])[0];
    expect(request).toMatchObject({
      uploadId: "upload-1",
      filePath: "C:/cache/exports/export-1.wav",
      parentId: "folder-out",
      fileName: "ok_271.wav",
      mimeType: "audio/wav",
      totalSize: 1000,
      chunkSize: EXPORT_UPLOAD_CHUNK_SIZE,
      token: "tok",
    });
    expect(EXPORT_UPLOAD_CHUNK_SIZE).toBe(8 * 1024 * 1024);
    expect(askConflict).not.toHaveBeenCalled();
  });

  it("refuses to report success when Drive confirms a different md5 or size", async () => {
    const badMd5 = deps({
      upload: vi.fn<UploadFn>().mockResolvedValue({
        fileId: "new-1",
        name: "ok_271.wav",
        size: 1000,
        md5Checksum: "other",
      }),
    });
    await expect(exportArtifactToDrive(input, badMd5)).rejects.toMatchObject({
      code: "drive_verification_failed",
    });

    const badSize = deps({
      upload: vi.fn<UploadFn>().mockResolvedValue({
        fileId: "new-1",
        name: "ok_271.wav",
        size: 999,
        md5Checksum: "abc123",
      }),
    });
    await expect(exportArtifactToDrive(input, badSize)).rejects.toMatchObject({
      code: "drive_verification_failed",
    });
  });

  it("handles Skip/Replace/Keep both using the existing DrPlay conflict rules", async () => {
    const entry = driveFile();

    const skip = deps({
      listChildren: vi.fn().mockResolvedValue([entry]),
      getConflictMode: vi.fn().mockReturnValue("skip"),
    });
    expect(await exportArtifactToDrive(input, skip)).toEqual({
      status: "skipped",
      reason: "duplicate-name",
    });
    expect(skip.upload).not.toHaveBeenCalled();

    const replaceUpload = vi.fn<UploadFn>().mockResolvedValue({
      fileId: "existing-1",
      name: "ok_271.wav",
      size: 1000,
      md5Checksum: "abc123",
    });
    const replace = deps({
      listChildren: vi.fn().mockResolvedValue([entry]),
      getConflictMode: vi.fn().mockReturnValue("replace"),
      upload: replaceUpload,
    });
    await exportArtifactToDrive(input, replace);
    const replaceRequest = must(replaceUpload.mock.calls[0])[0];
    expect(replaceRequest).toMatchObject({ replaceFileId: "existing-1" });
    expect(replaceRequest.clientGeneratedId).toBeUndefined();

    const keepUpload = vi.fn<UploadFn>().mockResolvedValue({
      fileId: "new-2",
      name: "ok_271 (2).wav",
      size: 1000,
      md5Checksum: "abc123",
    });
    const keepBoth = deps({
      listChildren: vi
        .fn()
        .mockResolvedValue([
          entry,
          driveFile({ id: "existing-2", name: "ok_271 (1).wav" }),
        ]),
      getConflictMode: vi.fn().mockReturnValue("keepBoth"),
      upload: keepUpload,
    });
    await exportArtifactToDrive(input, keepBoth);
    expect(must(keepUpload.mock.calls[0])[0]).toMatchObject({
      fileName: "ok_271.wav",
      effectiveFileName: "ok_271 (2).wav",
    });
  });

  it("asks in Ask mode with identical-file detection and applies the answer", async () => {
    const entry = driveFile();
    const askUpload = vi.fn<UploadFn>().mockResolvedValue({
      fileId: "existing-1",
      name: "ok_271.wav",
      size: 1000,
      md5Checksum: "abc123",
    });
    const ask = deps({
      listChildren: vi.fn().mockResolvedValue([entry]),
      getConflictMode: vi.fn().mockReturnValue("ask"),
      askConflict: vi.fn().mockResolvedValue("replace"),
      upload: askUpload,
    });
    await exportArtifactToDrive(input, ask);
    expect(ask.askConflict).toHaveBeenCalledWith(
      "batch-1",
      expect.objectContaining({
        uploadId: "upload-1",
        fileName: "ok_271.wav",
        existingId: "existing-1",
        identical: true,
      }),
    );
    expect(must(askUpload.mock.calls[0])[0]).toMatchObject({
      replaceFileId: "existing-1",
    });

    const askSkip = deps({
      listChildren: vi.fn().mockResolvedValue([entry]),
      getConflictMode: vi.fn().mockReturnValue("ask"),
      askConflict: vi.fn().mockResolvedValue("skip"),
    });
    expect(await exportArtifactToDrive(input, askSkip)).toEqual({
      status: "skipped",
      reason: "duplicate-name",
    });
    expect(askSkip.upload).not.toHaveBeenCalled();
  });

  it("resumes an interrupted upload session without creating a duplicate file", async () => {
    const upload = vi
      .fn<UploadFn>()
      .mockImplementationOnce((_request, onEvent) => {
        onEvent({
          stage: "session",
          uploadId: "upload-1",
          sessionUri: "session-uri-1",
          total: 1000,
          fileId: "drive-file-id-1",
        });
        return Promise.reject(codedError("network", "network: reset"));
      })
      .mockResolvedValueOnce({
        fileId: "drive-file-id-1",
        name: "ok_271.wav",
        size: 1000,
        md5Checksum: "abc123",
      });
    const sleep = vi.fn().mockResolvedValue(undefined);
    await exportArtifactToDrive(input, deps({ upload, sleep }));
    expect(upload).toHaveBeenCalledTimes(2);
    const second = must(upload.mock.calls[1])[0];
    expect(second).toMatchObject({
      resumeSessionUri: "session-uri-1",
      clientGeneratedId: "drive-file-id-1",
      chunkSize: EXPORT_UPLOAD_CHUNK_SIZE,
    });
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(must(sleep.mock.calls[0])[0]).toBeGreaterThan(0);
  });

  it("clears an expired resume session on retry and bounds retries", async () => {
    const upload = vi
      .fn<UploadFn>()
      .mockImplementationOnce((_request, onEvent) => {
        onEvent({
          stage: "session",
          uploadId: "upload-1",
          sessionUri: "old-session",
          total: 1000,
          fileId: "drive-file-id-1",
        });
        return Promise.reject(
          codedError("session_expired", "session_expired: gone"),
        );
      })
      .mockResolvedValueOnce({
        fileId: "drive-file-id-1",
        name: "ok_271.wav",
        size: 1000,
        md5Checksum: "abc123",
      });
    await exportArtifactToDrive(
      input,
      deps({ upload, sleep: vi.fn().mockResolvedValue(undefined) }),
    );
    const second = must(upload.mock.calls[1])[0];
    expect(second.resumeSessionUri).toBeUndefined();
    expect(second.clientGeneratedId).toBe("drive-file-id-1");

    const alwaysFail = vi
      .fn<UploadFn>()
      .mockRejectedValue(codedError("network", "network: down"));
    const sleep = vi.fn().mockResolvedValue(undefined);
    await expect(
      exportArtifactToDrive(input, deps({ upload: alwaysFail, sleep })),
    ).rejects.toMatchObject({ code: "network" });
    expect(alwaysFail).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it("refreshes the token once on auth failure", async () => {
    const getToken = vi
      .fn()
      .mockResolvedValueOnce("old-token")
      .mockResolvedValueOnce("fresh-token");
    const upload = vi
      .fn<UploadFn>()
      .mockRejectedValueOnce(codedError("auth", "auth: expired"))
      .mockResolvedValueOnce({
        fileId: "new-1",
        name: "ok_271.wav",
        size: 1000,
        md5Checksum: "abc123",
      });
    await exportArtifactToDrive(
      input,
      deps({ getToken, upload, sleep: vi.fn().mockResolvedValue(undefined) }),
    );
    expect(getToken).toHaveBeenNthCalledWith(1, false);
    expect(getToken).toHaveBeenNthCalledWith(2, true);
    expect(must(upload.mock.calls[1])[0]).toMatchObject({
      token: "fresh-token",
    });
  });

  it("fails clearly when there is no token or export render is invalid", async () => {
    const d = deps({ getToken: vi.fn().mockResolvedValue(null) });
    await expect(exportArtifactToDrive(input, d)).rejects.toBeInstanceOf(
      ExportFlowError,
    );
    expect(d.upload).not.toHaveBeenCalled();
  });
});

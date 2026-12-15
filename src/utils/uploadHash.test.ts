// @vitest-environment jsdom
// Slice 2: the TS wrapper around the Rust `hash_upload_file` command. It is the
// single entry point conflict detection will use to compute a local file's MD5;
// it must normalize the digest to lowercase and surface failures with context
// instead of swallowing them.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { invokeMock, captureErrorMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  captureErrorMock: vi.fn(() => Promise.resolve()),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: invokeMock,
}));
vi.mock("./errorLog", () => ({
  captureError: captureErrorMock,
}));

import { hashUploadFile } from "./uploadHash";

const PATH = "C:\\music\\a.mp3";

beforeEach(() => {
  invokeMock.mockReset();
  captureErrorMock.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("hashUploadFile", () => {
  it("invokes hash_upload_file with the file path and lowercases the digest", async () => {
    invokeMock.mockResolvedValue("D41D8CD98F00B204E9800998ECF8427E\n");

    await expect(hashUploadFile(PATH)).resolves.toBe(
      "d41d8cd98f00b204e9800998ecf8427e",
    );
    expect(invokeMock).toHaveBeenCalledWith("hash_upload_file", {
      path: PATH,
    });
  });

  it("throws an error with context and logs when the command rejects", async () => {
    invokeMock.mockRejectedValue(
      new Error("cannot extend fs scope: path does not exist"),
    );

    await expect(hashUploadFile(PATH)).rejects.toThrow(
      /hash_upload_file failed:.*cannot extend fs scope/,
    );
    expect(captureErrorMock).toHaveBeenCalled();
  });

  it("throws when the command resolves with a non-string digest", async () => {
    invokeMock.mockResolvedValue(null);

    await expect(hashUploadFile(PATH)).rejects.toThrow(
      /hash_upload_file.*no digest/,
    );
    expect(captureErrorMock).toHaveBeenCalled();
  });
});

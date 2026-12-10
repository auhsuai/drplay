import { describe, expect, it } from "vitest";
import type { TFunction } from "i18next";

import type { FolderUploadOutcome } from "./uploadFolderBatch";
import {
  FOLDER_SCAN_FAILED_KEY,
  folderUploadErrorKey,
  folderUploadMessage,
} from "./uploadFolderFeedback";

// `simpleToast` shows ONE toast: a second `showToast` replaces the first. The
// three facts of a folder upload (queued / skipped / truncated) therefore have
// to become one sentence, and that sentence is what these tests pin.
//
// The failure side is a mapping. Engine slugs keep their sentence; anything else
// - a scan failure, a folder create, a busy refusal, a Tauri rejection - reads
// as "that folder couldn't be read", never as `upload.errors.unknown`, because
// "the upload failed" is the wrong sentence for "nothing was uploaded yet".

const OUTCOME: FolderUploadOutcome = {
  enqueued: 0,
  skippedFiles: 0,
  skippedEntries: 0,
  truncated: false,
  createdFolders: 0,
};

interface FakeTranslate {
  t: TFunction;
  calls: string[];
}

/** A `t` that reports the KEY (and its count) instead of the copy: the test is
 *  about which sentences are chosen, the parole belongs to the locale files. */
function fakeTranslate(): FakeTranslate {
  const calls: string[] = [];
  const translate = (key: string, options?: { count?: number }): string => {
    const withCount =
      options?.count === undefined ? key : `${key}#${String(options.count)}`;
    calls.push(withCount);
    return withCount;
  };
  return { t: translate as unknown as TFunction, calls };
}

describe("folderUploadMessage", () => {
  it("counts the queued files when there is nothing to skip", () => {
    const { t, calls } = fakeTranslate();

    const message = folderUploadMessage(
      { ...OUTCOME, enqueued: 12, createdFolders: 3 },
      t,
    );

    expect(message).toBe("upload.folder_queued#12");
    expect(calls).toEqual(["upload.folder_queued#12"]);
  });

  it("adds one skip count that covers plan skips and scan skips alike", () => {
    const { t } = fakeTranslate();

    const message = folderUploadMessage(
      { ...OUTCOME, enqueued: 2, skippedFiles: 3, skippedEntries: 1 },
      t,
    );

    // One number for the user: "skipped" is a single fact even though it has
    // two causes (unsupported extension, unreadable entry).
    expect(message).toBe("upload.folder_queued#2 · upload.folder_skipped#4");
  });

  it("adds the truncation note last", () => {
    const { t } = fakeTranslate();

    const message = folderUploadMessage(
      { ...OUTCOME, enqueued: 1, skippedFiles: 1, truncated: true },
      t,
    );

    expect(message).toBe(
      "upload.folder_queued#1 · upload.folder_skipped#1 · upload.folder_truncated",
    );
  });

  it("says the folder was empty - not that zero files were added", () => {
    const { t } = fakeTranslate();

    const message = folderUploadMessage({ ...OUTCOME, skippedFiles: 5 }, t);

    expect(message).toBe("upload.folder_empty · upload.folder_skipped#5");
  });
});

describe("folderUploadErrorKey", () => {
  it("keeps the engine sentence for an engine code", () => {
    expect(folderUploadErrorKey({ code: "auth" })).toBe("upload.errors.auth");
    expect(folderUploadErrorKey({ code: "network" })).toBe(
      "upload.errors.network",
    );
  });

  it("maps every folder-level failure to the folder sentence", () => {
    for (const code of [
      "folder_scan_failed",
      "folder_create_failed",
      "folder_upload_busy",
    ]) {
      expect(folderUploadErrorKey({ code })).toBe(FOLDER_SCAN_FAILED_KEY);
    }
  });

  it("falls back for a value with no usable code", () => {
    for (const value of [new Error("boom"), null, undefined, "text", 7, {}]) {
      expect(folderUploadErrorKey(value)).toBe(FOLDER_SCAN_FAILED_KEY);
    }
  });

  it("does not let a prototype key become a code", () => {
    // A code is read from a Map, not from an object: `toString`/`__proto__`
    // must not resolve to an Object.prototype member.
    expect(folderUploadErrorKey({ code: "toString" })).toBe(
      FOLDER_SCAN_FAILED_KEY,
    );
    expect(folderUploadErrorKey({ code: "__proto__" })).toBe(
      FOLDER_SCAN_FAILED_KEY,
    );
  });
});

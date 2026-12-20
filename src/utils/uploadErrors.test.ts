import { describe, expect, it } from "vitest";
import { uploadErrorKey } from "./uploadErrors";
import { UPLOAD_ERROR_CODES } from "./uploadJobTypes";

// The upload UI never prints Rust prose: `uploadErrorKey` maps a stable engine
// slug to one translation key, so one code is always one sentence per locale.
// These tests pin the two halves of that contract: every code the engine can
// report has its OWN key (no accidental fallthrough to `unknown`, which would
// silently hide a code from the user), and anything the table does not know is
// a total function that still answers.

describe("uploadErrorKey", () => {
  it("maps each of the thirteen engine codes to its own locale key", () => {
    // Guard the count so adding a code to the union without translating it here
    // fails loudly instead of quietly reporting "the upload failed".
    expect(UPLOAD_ERROR_CODES).toHaveLength(13);

    for (const code of UPLOAD_ERROR_CODES) {
      expect(uploadErrorKey(code)).toBe(`upload.errors.${code}`);
    }
  });

  it("keeps one distinct key per code (no two codes collapse together)", () => {
    const keys = UPLOAD_ERROR_CODES.map((code) => uploadErrorKey(code));
    expect(new Set(keys).size).toBe(UPLOAD_ERROR_CODES.length);
    for (const key of keys) {
      expect(key).not.toBe("upload.errors.unknown");
    }
  });

  it("falls back to the generic key for a code this build does not know", () => {
    // A newer engine (or a corrupted persisted row) can name a code that is not
    // in the union: "something went wrong while uploading" is always true,
    // a missing translation is not.
    expect(uploadErrorKey("quota_exceeded")).toBe("upload.errors.unknown");
    expect(uploadErrorKey("CANCELLED")).toBe("upload.errors.unknown");
    expect(uploadErrorKey(" cancelled")).toBe("upload.errors.unknown");
  });

  it("never throws and never returns an empty key for odd input", () => {
    for (const code of ["", " ", "0", "__proto__", "constructor", "toString"]) {
      const key = uploadErrorKey(code);
      expect(key).toBe("upload.errors.unknown");
      expect(key.length).toBeGreaterThan(0);
    }
  });

  it("treats a prototype key as unknown instead of returning Object internals", () => {
    // `KEY_BY_CODE[code] ?? fallback` must not answer with `Object.prototype`
    // members: a plain object lookup would return a function for "toString".
    expect(typeof uploadErrorKey("toString")).toBe("string");
    expect(uploadErrorKey("toString")).toBe("upload.errors.unknown");
  });
});

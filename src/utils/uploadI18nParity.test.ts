import { describe, expect, it } from "vitest";
import en from "../locales/en/translation.json";
import vi from "../locales/vi/translation.json";
import { UPLOAD_ERROR_CODES } from "./uploadJobTypes";

// Anti-forgetting test for the upload copy (P6).
//
// A missing translation does not fail the build: i18next falls back to the key,
// so the user sees `upload.errors.session_expired` instead of a sentence. These
// tests compare the two locale files structurally, which is the only way to
// notice "I added the Vietnamese string and forgot the English one" (or the
// other way round).
//
// Scope: the `upload` subtree plus every top-level `settings.upload*` key. The
// rest of the app has its own copy work; this feature only claims those.

type Json = Record<string, unknown>;

/** Every leaf path of an object, `a.b.c` style. Empty objects/arrays count as
 *  leaves too: a key that exists on one side and not the other is the failure
 *  this test is about. */
function flatten(value: unknown, prefix = "", out: string[] = []): string[] {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const entries = Object.entries(value as Json);
    if (entries.length === 0 && prefix.length > 0) out.push(prefix);
    for (const [key, child] of entries) {
      flatten(child, prefix.length > 0 ? `${prefix}.${key}` : key, out);
    }
    return out;
  }
  out.push(prefix);
  return out;
}

function uploadKeys(locale: Json): string[] {
  const keys = flatten(locale["upload"], "upload");
  const settings = locale["settings"];
  if (typeof settings === "object" && settings !== null) {
    for (const key of Object.keys(settings)) {
      if (key.startsWith("upload")) keys.push(`settings.${key}`);
    }
  }
  return keys.sort();
}

function readAt(locale: Json, path: string): unknown {
  let cursor: unknown = locale;
  for (const part of path.split(".")) {
    if (typeof cursor !== "object" || cursor === null) return undefined;
    cursor = (cursor as Json)[part];
  }
  return cursor;
}

const enKeys = uploadKeys(en);
const viKeys = uploadKeys(vi);

describe("upload locale parity (en vs vi)", () => {
  it("has at least one key (the reader really saw the upload subtree)", () => {
    // Guards against a rename of the `upload` block silently emptying this
    // whole suite: an empty comparison would pass forever.
    expect(enKeys.length).toBeGreaterThan(30);
    expect(enKeys).toContain("upload.errors.unknown");
    expect(enKeys).toContain("settings.upload_streams");
    expect(enKeys).toContain("settings.upload_conflict_label");
    expect(enKeys).toContain("settings.upload_conflict_ask");
    expect(enKeys).toContain("settings.upload_conflict_skip");
    expect(enKeys).toContain("settings.upload_conflict_replace");
    expect(enKeys).toContain("settings.upload_conflict_keep_both");
    expect(enKeys).not.toContain("settings.upload_conflict_desc");
  });

  it("uses the short conflict labels in both locales", () => {
    expect({
      ask: readAt(en as Json, "settings.upload_conflict_ask"),
      skip: readAt(en as Json, "settings.upload_conflict_skip"),
      replace: readAt(en as Json, "settings.upload_conflict_replace"),
      keepBoth: readAt(en as Json, "settings.upload_conflict_keep_both"),
    }).toEqual({
      ask: "Ask each time",
      skip: "Skip",
      replace: "Replace",
      keepBoth: "Keep both",
    });
    expect({
      ask: readAt(vi as Json, "settings.upload_conflict_ask"),
      skip: readAt(vi as Json, "settings.upload_conflict_skip"),
      replace: readAt(vi as Json, "settings.upload_conflict_replace"),
      keepBoth: readAt(vi as Json, "settings.upload_conflict_keep_both"),
    }).toEqual({
      ask: "Hỏi mỗi lần",
      skip: "Bỏ qua",
      replace: "Thay thế",
      keepBoth: "Giữ cả hai",
    });
  });

  it("declares exactly the same keys in both locales", () => {
    const missingInVi = enKeys.filter((key) => !viKeys.includes(key));
    const missingInEn = viKeys.filter((key) => !enKeys.includes(key));
    expect({ missingInVi, missingInEn }).toEqual({
      missingInVi: [],
      missingInEn: [],
    });
  });

  it("has a non-empty string for every key in both locales", () => {
    const problems: string[] = [];
    for (const key of enKeys) {
      for (const [name, locale] of [
        ["en", en as Json],
        ["vi", vi as Json],
      ] as const) {
        const value = readAt(locale, key);
        if (typeof value !== "string" || value.trim().length === 0) {
          problems.push(`${name}:${key}`);
        }
      }
    }
    expect(problems).toEqual([]);
  });

  it("translates every engine error code, in both locales", () => {
    // The UI never shows Rust prose: one code = one sentence per language. A new
    // code added to the union must be translated before it can ship.
    expect(UPLOAD_ERROR_CODES.length).toBe(13);
    for (const code of UPLOAD_ERROR_CODES) {
      for (const locale of [en as Json, vi as Json]) {
        const value = readAt(locale, `upload.errors.${code}`);
        expect(typeof value).toBe("string");
        expect((value as string).length).toBeGreaterThan(0);
      }
    }
    for (const locale of [en as Json, vi as Json]) {
      expect(readAt(locale, "upload.errors.unknown")).toBeTruthy();
    }
  });
});

// English needs a singular form; Vietnamese does not inflect for number, so its
// two variants must read the same. i18next picks `_one`/`_other` from the
// `count` option, so a key whose call site forgets `count` silently renders the
// `_other` sentence ("Uploaded 1 files") — the exact bug this pins.
describe("upload plural copy (en vs vi)", () => {
  const PLURAL_KEYS = [
    "upload.summary_done",
    "upload.title_done",
    "upload.summary_partial",
    "upload.count",
    "upload.folder_queued",
    "upload.folder_skipped",
    "upload.group_failed",
    "upload.title_done_skipped",
    "upload.title_partial_skipped",
    "upload.summary_done_skipped",
    "upload.summary_partial_skipped",
    "upload.group_skipped",
    "upload.conflict.count",
    "upload.conflict.remaining",
  ] as const;

  it("has both variants, including the {{count}} placeholder, in both locales", () => {
    for (const key of PLURAL_KEYS) {
      for (const [name, locale] of [
        ["en", en as Json],
        ["vi", vi as Json],
      ] as const) {
        for (const suffix of ["_one", "_other"] as const) {
          const value = readAt(locale, `${key}${suffix}`);
          expect(`${name}:${key}${suffix}:${typeof value}`).toBe(
            `${name}:${key}${suffix}:string`,
          );
          expect((value as string).includes("{{count}}")).toBe(true);
        }
      }
    }
  });

  it("keeps Vietnamese number-neutral: _one and _other are the same sentence", () => {
    for (const key of PLURAL_KEYS) {
      expect(readAt(vi as Json, `${key}_one`)).toBe(
        readAt(vi as Json, `${key}_other`),
      );
    }
  });

  it("uses the English singular only for a count of one", () => {
    expect(readAt(en as Json, "upload.summary_done_one")).toBe(
      "Uploaded {{count}} file",
    );
    expect(readAt(en as Json, "upload.summary_done_other")).toBe(
      "Uploaded {{count}} files",
    );
  });
});

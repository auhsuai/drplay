import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  FIELD_BY_ID,
  FIELD_DEFS,
  FIELD_IDS,
  METADATA_COLUMN_IDS,
  ERROR_I18N_KEYS,
  getLanguageAliases,
} from ".";
import type { FilterFieldId } from ".";

function loadLocale(lang: "en" | "vi"): Record<string, unknown> {
  const raw = readFileSync(`src/locales/${lang}/translation.json`, "utf8");
  return JSON.parse(raw) as Record<string, unknown>;
}

function flattenKeys(value: unknown, prefix = ""): string[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return [prefix];
  }
  return Object.entries(value as Record<string, unknown>).flatMap(
    ([key, child]) =>
      flattenKeys(child, prefix === "" ? key : `${prefix}.${key}`),
  );
}

function getPath(root: Record<string, unknown>, path: string): unknown {
  let current: unknown = root;
  for (const part of path.split(".")) {
    if (typeof current !== "object" || current === null) return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

const REQUIRED_FIELDS: readonly FilterFieldId[] = [
  "artist",
  "album",
  "year",
  "genre",
  "duration",
  "bitrate",
  "bitdepth",
  "samplerate",
  "codec",
  "resolution",
  "size",
  "modified",
  "added",
  "type",
  "source",
  "plays",
  "watched",
  "recent",
  "cover",
  "lyrics",
  "subtitle",
  "duplicate",
  "path",
  "root",
  "scope",
];

const REQUIRED_COLUMNS = [
  "artist",
  "album",
  "year",
  "genre",
  "duration",
  "bitrate",
  "bitdepth",
  "samplerate",
  "codec",
  "resolution",
  "size",
  "modified",
  "added",
  "type",
  "source",
  "playCount",
  "watched",
  "recent",
  "cover",
  "lyrics",
  "subtitle",
  "duplicate",
  "path",
  "root",
  "scope",
];

describe("filter field registry", () => {
  it("has unique canonical ids and stable metadata columns", () => {
    expect(new Set(FIELD_IDS).size).toBe(FIELD_IDS.length);
    expect(FIELD_IDS).toEqual(FIELD_DEFS.map((f) => f.id));
    for (const field of REQUIRED_FIELDS) {
      expect(FIELD_BY_ID[field]).toBeDefined();
    }
    expect(FIELD_BY_ID.plays.columnId).toBe("playCount");
    expect(new Set(METADATA_COLUMN_IDS).size).toBe(METADATA_COLUMN_IDS.length);
    for (const column of REQUIRED_COLUMNS) {
      expect(METADATA_COLUMN_IDS).toContain(column);
    }
  });

  it("uses no-diacritic aliases and gates vi extras by language", () => {
    for (const def of FIELD_DEFS) {
      for (const alias of [...def.aliases.en, ...def.aliases.viExtra]) {
        expect(alias).toBe(alias.toLowerCase());
        expect(alias.normalize("NFD").replace(/[\u0300-\u036f]/g, "")).toBe(
          alias,
        );
        expect(alias).not.toContain("đ");
      }
    }
    const en = getLanguageAliases("en");
    const vi = getLanguageAliases("vi");
    expect(en.fields.get("type")).toBe("type");
    expect(en.fields.get("loai")).toBeUndefined();
    expect(vi.fields.get("loai")).toBe("type");
    expect(vi.fields.get("type")).toBe("type");
    expect(en.operators.get("chuaro")).toBeUndefined();
    expect(vi.operators.get("chuaro")).toBe("missing");
    expect(vi.operators.get("thieu")).toBe("missing");
    expect(vi.operators.get("khong_chua")).toBe("notContain");
    expect(vi.operators.get("khongchua")).toBeUndefined();
    // Diacritic forms are never aliases.
    expect(vi.fields.get("loại")).toBeUndefined();
    expect(vi.operators.get("chưa rõ")).toBeUndefined();
  });

  it("keeps en and vi translation key sets aligned", () => {
    const en = loadLocale("en");
    const vi = loadLocale("vi");
    const enKeys = flattenKeys(en).sort();
    const viKeys = flattenKeys(vi).sort();
    expect(enKeys).toEqual(viKeys);
  });

  it("provides label/help/example keys for every field and error code in both locales", () => {
    for (const lang of ["en", "vi"] as const) {
      const locale = loadLocale(lang);
      for (const def of FIELD_DEFS) {
        for (const key of [def.labelKey, def.helpKey, def.exampleKey]) {
          const value = getPath(locale, key);
          expect(typeof value, `${lang}:${key}`).toBe("string");
          expect((value as string).length).toBeGreaterThan(0);
        }
      }
      for (const key of Object.values(ERROR_I18N_KEYS)) {
        expect(typeof getPath(locale, key), `${lang}:${key}`).toBe("string");
      }
      for (const key of [
        "filters.suggestions.field",
        "filters.suggestions.operator",
        "filters.suggestions.value",
        "filters.suggestions.correction",
      ]) {
        expect(typeof getPath(locale, key), `${lang}:${key}`).toBe("string");
      }
    }
  });
});

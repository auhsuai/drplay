import { describe, expect, it } from "vitest";
import en from "../locales/en/translation.json";
import vi from "../locales/vi/translation.json";
import {
  TELEGRAM_MANIFEST_ERROR_CODES,
  manifestErrorKey,
} from "./telegramManifest";

type Json = Record<string, unknown>;

function readAt(locale: Json, path: string): unknown {
  let cursor: unknown = locale;
  for (const part of path.split(".")) {
    if (typeof cursor !== "object" || cursor === null) return undefined;
    cursor = (cursor as Json)[part];
  }
  return cursor;
}

function flatten(value: unknown, prefix = "", out: string[] = []): string[] {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    for (const [key, child] of Object.entries(value as Json)) {
      flatten(child, prefix.length > 0 ? `${prefix}.${key}` : key, out);
    }
    return out;
  }
  out.push(prefix);
  return out;
}

const KEYS = [
  "telegram.manifest.status_ok",
  "telegram.manifest.status_incomplete",
  "telegram.manifest.status_invalid",
  "telegram.manifest.play_unavailable_ok",
  "telegram.manifest.play_unavailable_incomplete",
  "telegram.manifest.play_unavailable_invalid",
  "telegram.manifest.delete_action",
  "telegram.manifest.delete_title",
  "telegram.manifest.delete_confirm",
  "telegram.manifest.delete_confirm_button",
  "telegram.manifest.deleting",
  "telegram.manifest.delete_success",
  "telegram.manifest.delete_partial",
  "telegram.manifest.delete_failed",
] as const;

describe("Telegram manifest locale parity (en vs vi)", () => {
  it("has the exact same manifest keys in both locales", () => {
    const enKeys = flatten(en).filter((key) =>
      key.startsWith("telegram.manifest."),
    );
    const viKeys = flatten(vi).filter((key) =>
      key.startsWith("telegram.manifest."),
    );
    expect(enKeys.sort()).toEqual(viKeys.sort());
    expect(enKeys.length).toBeGreaterThan(20);
  });

  it("has non-empty strings for every manifest key", () => {
    for (const key of KEYS) {
      for (const locale of [en as Json, vi as Json]) {
        const value = readAt(locale, key);
        expect(typeof value).toBe("string");
        expect((value as string).trim().length).toBeGreaterThan(0);
      }
    }
  });

  it("translates every manifest error code in both locales", () => {
    for (const code of TELEGRAM_MANIFEST_ERROR_CODES) {
      const key = manifestErrorKey(code);
      for (const locale of [en as Json, vi as Json]) {
        const value = readAt(locale, key);
        expect(`${key}:${typeof value}`).toBe(`${key}:string`);
        expect((value as string).trim().length).toBeGreaterThan(0);
      }
    }
    expect(manifestErrorKey("nope")).toBe("telegram.manifest.errors.unknown");
  });

  it("keeps placeholders in both locales", () => {
    const placeholders: ReadonlyArray<[string, string[]]> = [
      ["telegram.manifest.status_ok", ["{{parts}}"]],
      ["telegram.manifest.status_incomplete", ["{{missing}}", "{{corrupt}}"]],
      [
        "telegram.manifest.play_unavailable_incomplete",
        ["{{missing}}", "{{corrupt}}"],
      ],
      [
        "telegram.manifest.delete_confirm",
        ["{{parts}}", "{{total}}"],
      ],
      ["telegram.manifest.delete_success", ["{{deleted}}"]],
      [
        "telegram.manifest.delete_partial",
        ["{{deleted}}", "{{total}}", "{{failed}}"],
      ],
    ];
    for (const [key, tokens] of placeholders) {
      for (const locale of [en as Json, vi as Json]) {
        const value = readAt(locale, key) as string;
        for (const token of tokens) expect(value).toContain(token);
      }
    }
  });
});

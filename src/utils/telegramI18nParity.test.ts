import { describe, expect, it } from "vitest";
import en from "../locales/en/translation.json";
import vi from "../locales/vi/translation.json";

type Json = Record<string, unknown>;

function readAt(locale: Json, path: string): unknown {
  let cursor: unknown = locale;
  for (const part of path.split(".")) {
    if (typeof cursor !== "object" || cursor === null) return undefined;
    cursor = (cursor as Json)[part];
  }
  return cursor;
}

const TELEGRAM_SAFE_MENU_KEYS = [
  "menu.download",
  "menu.download_song",
  "menu.add_to_queue",
  "menu.add_to_playlist",
  "remove_from_playlist",
  "queue.remove_from_queue",
] as const;

const MENU_KEYS = [
  "menu.download_folder_title",
  "menu.download_failed_telegram_limited",
  "menu.download_failed_telegram_not_found",
  "menu.download_failed_telegram_unavailable",
  "menu.download_failed_telegram_failed",
] as const;

describe("Telegram download locale parity (en vs vi)", () => {
  it("declares every Telegram download key in both locales", () => {
    for (const key of MENU_KEYS) {
      for (const [name, locale] of [
        ["en", en as Json],
        ["vi", vi as Json],
      ] as const) {
        const value = readAt(locale, key);
        expect(`${name}:${key}:${typeof value}`).toBe(`${name}:${key}:string`);
        expect((value as string).trim().length).toBeGreaterThan(0);
      }
    }
  });

  it("uses the same set of Telegram download keys in both locales", () => {
    const pick = (locale: Json) =>
      MENU_KEYS.filter((key) => readAt(locale, key) !== undefined).sort();
    expect(pick(en)).toEqual(pick(vi));
    expect(pick(en)).toEqual([...MENU_KEYS].sort());
  });

  it("keeps labels short and free of source names in unified dialog copy", () => {
    const title = readAt(en, "menu.download_folder_title");
    expect(title).toBe("Choose where to save");
    expect(readAt(vi, "menu.download_folder_title")).toBe("Chọn nơi lưu");
  });
});

describe("Telegram-safe unified menu locale parity (en vs vi)", () => {
  it("declares every reused menu key in both locales without new source labels", () => {
    for (const key of TELEGRAM_SAFE_MENU_KEYS) {
      for (const [name, locale] of [
        ["en", en as Json],
        ["vi", vi as Json],
      ] as const) {
        const value = readAt(locale, key);
        expect(`${name}:${key}:${typeof value}`).toBe(`${name}:${key}:string`);
        expect((value as string).trim().length).toBeGreaterThan(0);
      }
    }
  });
});

describe("Telegram premium limit notice locale parity (en vs vi)", () => {
  const KEY = "telegram.premium_limit_notice";

  it("declares the notice in both locales with retry and period placeholders", () => {
    for (const [name, locale] of [
      ["en", en as Json],
      ["vi", vi as Json],
    ] as const) {
      const value = readAt(locale, KEY);
      expect(`${name}:${KEY}:${typeof value}`).toBe(`${name}:${KEY}:string`);
      expect((value as string).trim().length).toBeGreaterThan(0);
      expect(value as string).toContain("{{seconds}}");
      expect(value as string).toContain("{{period}}");
    }
  });
});

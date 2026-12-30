import { describe, expect, it } from "vitest";

import en from "../locales/en/translation.json";
import vi from "../locales/vi/translation.json";
import { DRIVE_TO_TELEGRAM_ERROR_CODES } from "./uploadJobConstants";

type Json = Record<string, unknown>;

function readAt(locale: Json, path: string): unknown {
  let cursor: unknown = locale;
  for (const part of path.split(".")) {
    if (typeof cursor !== "object" || cursor === null) return undefined;
    cursor = (cursor as Json)[part];
  }
  return cursor;
}

const DIALOG_KEYS = [
  "drive_to_telegram.title",
  "drive_to_telegram.subtitle",
  "drive_to_telegram.saved_messages",
  "drive_to_telegram.loading_chats",
  "drive_to_telegram.empty",
  "drive_to_telegram.no_results",
  "drive_to_telegram.topics_label",
  "drive_to_telegram.topics_loading",
  "drive_to_telegram.topics_empty",
  "drive_to_telegram.topic_general",
  "drive_to_telegram.topics_error",
  "drive_to_telegram.folder_empty",
  "drive_to_telegram.folder_summary",
  "drive_to_telegram.folder_truncated",
  "drive_to_telegram.folder_scan_failed",
  "drive_to_telegram.sign_in_required",
  "upload.part_progress",
  "menu.copy_to_telegram",
] as const;

describe("Drive -> Telegram copy locale parity (en vs vi)", () => {
  it("declares every dialog/menu key in both locales", () => {
    for (const key of DIALOG_KEYS) {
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

  it("translates every Drive -> Telegram error code in both locales", () => {
    for (const code of DRIVE_TO_TELEGRAM_ERROR_CODES) {
      for (const [name, locale] of [
        ["en", en as Json],
        ["vi", vi as Json],
      ] as const) {
        const value = readAt(locale, `upload.errors.${code}`);
        expect(`${name}:${code}:${typeof value}`).toBe(
          `${name}:${code}:string`,
        );
        expect((value as string).trim().length).toBeGreaterThan(0);
      }
    }
  });
});

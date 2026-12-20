import type { TFunction } from "i18next";
import { describe, expect, it } from "vitest";
import {
  TelegramCommandError,
  type TelegramCodeRequestResult,
} from "../../../utils/telegram";
import {
  countdownSeconds,
  digitsOnly,
  resolveCodeLength,
  resolveCountryIso2,
  resolveErrorMessage,
  resolveSentMessage,
  sanitizeCountryCode,
  telegramErrorKey,
} from "./model";

const t = ((key: string) => key) as unknown as TFunction;

function meta(
  overrides: Partial<TelegramCodeRequestResult> = {},
): TelegramCodeRequestResult {
  return {
    flowId: "f",
    codeType: "sms",
    codeLength: 5,
    timeoutSecs: 0,
    nextCodeType: null,
    emailPattern: null,
    ...overrides,
  };
}

describe("TelegramLoginDialog model", () => {
  it("maps Telegram error codes to locale keys with generic fallback", () => {
    expect(telegramErrorKey("invalid_phone")).toBe(
      "telegram.errors.invalid_phone",
    );
    expect(telegramErrorKey("flood_wait")).toBe("telegram.errors.flood_wait");
    expect(telegramErrorKey("restart_required")).toBe(
      "telegram.errors.restart_required",
    );
    expect(telegramErrorKey("io_error")).toBe("telegram.errors.io_error");
    expect(telegramErrorKey("premium_flood_wait")).toBe(
      "telegram.errors.generic",
    );
  });

  it.each([
    [null, 0],
    [Number.NaN, 0],
    [-3, 0],
    [0, 0],
    [0.9, 0],
    [3.7, 3],
    [10, 10],
  ])("countdownSeconds(%s) = %d", (value, expected) => {
    expect(countdownSeconds(value)).toBe(expected);
  });

  it("strips non-digits", () => {
    expect(digitsOnly(" 0912-345-678 ")).toBe("0912345678");
    expect(digitsOnly("+84 (912) abc")).toBe("84912");
  });

  it.each([
    [" + 8 4 ", "+84"],
    ["++8+4", "+84"],
    ["-8 4 x", "84"],
    ["+", "+"],
  ])("sanitizes country code %s to %s", (value, expected) => {
    expect(sanitizeCountryCode(value)).toBe(expected);
  });

  it.each([
    ["+84", "VN"],
    ["+1", "US"],
    ["+1242", "BS"],
    ["+44", "GB"],
    ["+61", "AU"],
    ["+81", "JP"],
    ["+8", null],
    ["+999", null],
    ["+", null],
    ["84", null],
  ])("resolves country iso2 for %s", (code, expected) => {
    expect(resolveCountryIso2(code)).toBe(expected);
  });

  it("resolves error messages including the live flood countdown", () => {
    const flood = new TelegramCommandError("flood_wait", { retryAfterSecs: 3 });
    expect(resolveErrorMessage(t, okError("network"), 0)).toBe(
      "telegram.errors.network",
    );
    expect(resolveErrorMessage(t, flood, 2)).toBe(
      "telegram.errors.flood_wait",
    );
    expect(resolveErrorMessage(t, null, 3)).toBeNull();
  });

  function okError(code: "network"): TelegramCommandError {
    return new TelegramCommandError(code, {});
  }

  it.each([
    [meta({ codeType: "app" }), "telegram.code_sent.app"],
    [meta({ codeType: "sms" }), "telegram.code_sent.sms"],
    [meta({ codeType: "call" }), "telegram.code_sent.call"],
    [meta({ codeType: "email" }), "telegram.code_sent.email"],
    [
      meta({ codeType: "email", emailPattern: "a***@gmail.com" }),
      "telegram.code_sent.email_pattern",
    ],
    [meta({ codeType: "unknown" }), "telegram.code_sent.unknown"],
  ])("resolves sent message for %o", (codeMeta, expected) => {
    expect(resolveSentMessage(t, codeMeta)).toBe(expected);
  });

  it("returns null sent message without code metadata", () => {
    expect(resolveSentMessage(t, null)).toBeNull();
  });

  it.each([
    [meta({ codeLength: 5 }), 5],
    [meta({ codeLength: 0 }), null],
    [meta({ codeLength: null }), null],
    [null, null],
  ])("resolves code length for %o", (codeMeta, expected) => {
    expect(resolveCodeLength(codeMeta)).toBe(expected);
  });
});

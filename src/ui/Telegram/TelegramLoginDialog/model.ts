import { allCountries } from "country-telephone-data";
import type { TFunction } from "i18next";
import type {
  TelegramCodeRequestResult,
  TelegramCommandError,
  TelegramErrorCode,
} from "../../../utils/telegram";
import type { TelegramErrorKey } from "./types";

export function telegramErrorKey(code: TelegramErrorCode): TelegramErrorKey {
  switch (code) {
    case "invalid_phone":
      return "telegram.errors.invalid_phone";
    case "invalid_code":
      return "telegram.errors.invalid_code";
    case "code_expired":
      return "telegram.errors.code_expired";
    case "password_invalid":
      return "telegram.errors.password_invalid";
    case "flood_wait":
      return "telegram.errors.flood_wait";
    case "network":
      return "telegram.errors.network";
    case "sign_up_required":
      return "telegram.errors.sign_up_required";
    case "restart_required":
      return "telegram.errors.restart_required";
    case "server_error":
      return "telegram.errors.server_error";
    case "not_configured":
      return "telegram.errors.not_configured";
    case "io_error":
      return "telegram.errors.io_error";
    default:
      return "telegram.errors.generic";
  }
}

export function countdownSeconds(value: number | null): number {
  if (value === null || !Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

export function digitsOnly(value: string): string {
  return value.replace(/\D/g, "");
}

export function sanitizeCountryCode(value: string): string {
  const cleaned = value.replace(/[^\d+]/g, "");
  return cleaned.startsWith("+")
    ? `+${cleaned.slice(1).replace(/\+/g, "")}`
    : cleaned.replace(/\+/g, "");
}

// Calling code -> ISO alpha-2, from country-telephone-data (which carries the
// NANP area-code entries such as +1242 Bahamas). Lower priority wins (+1 -> US
// over CA); a format-bearing entry beats format-less shared-code territories
// (+44 -> GB, +61 -> AU); remaining ties keep the later entry.
export const DIAL_CODE_COUNTRIES: ReadonlyMap<string, string> = (() => {
  const best = new Map<
    string,
    { iso2: string; priority: number; hasFormat: boolean }
  >();
  for (const country of allCountries) {
    const candidate = {
      iso2: country.iso2.toUpperCase(),
      priority: country.priority,
      hasFormat: Boolean(country.format),
    };
    const current = best.get(country.dialCode);
    const better =
      current === undefined ||
      candidate.priority < current.priority ||
      (candidate.priority === current.priority &&
        (candidate.hasFormat || !current.hasFormat));
    if (better) best.set(country.dialCode, candidate);
  }
  return new Map(
    Array.from(best, ([dialCode, entry]) => [dialCode, entry.iso2] as const),
  );
})();

export const DIAL_CODES_LONGEST_FIRST: readonly string[] = Array.from(
  DIAL_CODE_COUNTRIES.keys(),
).sort((a, b) => b.length - a.length);

export function resolveCountryIso2(countryCode: string): string | null {
  if (!countryCode.startsWith("+")) return null;
  const digits = countryCode.slice(1);
  if (digits.length === 0) return null;
  for (const dialCode of DIAL_CODES_LONGEST_FIRST) {
    if (digits.startsWith(dialCode)) {
      return DIAL_CODE_COUNTRIES.get(dialCode) ?? null;
    }
  }
  return null;
}

export function resolveErrorMessage(
  t: TFunction,
  error: TelegramCommandError | null,
  floodIn: number,
): string | null {
  if (error === null) return null;
  return error.code === "flood_wait"
    ? t("telegram.errors.flood_wait", { seconds: floodIn })
    : t(telegramErrorKey(error.code));
}

export function resolveSentMessage(
  t: TFunction,
  codeMeta: TelegramCodeRequestResult | null,
): string | null {
  if (codeMeta === null) return null;
  switch (codeMeta.codeType) {
    case "app":
      return t("telegram.code_sent.app");
    case "sms":
      return t("telegram.code_sent.sms");
    case "call":
      return t("telegram.code_sent.call");
    case "email":
      return codeMeta.emailPattern
        ? t("telegram.code_sent.email_pattern", {
            pattern: codeMeta.emailPattern,
          })
        : t("telegram.code_sent.email");
    case "unknown":
      return t("telegram.code_sent.unknown");
  }
}

export function resolveCodeLength(
  codeMeta: TelegramCodeRequestResult | null,
): number | null {
  return codeMeta?.codeLength !== null &&
    codeMeta?.codeLength !== undefined &&
    codeMeta.codeLength > 0
    ? codeMeta.codeLength
    : null;
}

import type { TFunction } from "i18next";

import type {
  TelegramCommandError,
  TelegramLoginErrorCode,
} from "../utils/telegram";
import {
  isTelegramManifestErrorCode,
  manifestErrorKey,
} from "../utils/telegramManifest";

const LIST_ERROR_I18N_KEYS = {
  not_configured: "telegram.errors.not_configured",
  invalid_phone: "telegram.errors.generic",
  invalid_code: "telegram.errors.generic",
  code_expired: "telegram.errors.generic",
  password_invalid: "telegram.errors.generic",
  flood_wait: "telegram.errors.generic",
  network: "telegram.errors.network",
  sign_up_required: "telegram.errors.generic",
  restart_required: "telegram.errors.restart_required",
  server_error: "telegram.errors.server_error",
  io_error: "telegram.errors.io_error",
} as const satisfies Record<TelegramLoginErrorCode, string>;

function floodWaitSeconds(error: TelegramCommandError): number | null {
  if (
    error.retryAfterSecs === null ||
    !Number.isFinite(error.retryAfterSecs) ||
    error.retryAfterSecs <= 0
  ) {
    return null;
  }
  return Math.ceil(error.retryAfterSecs);
}

/** One localized sentence for a Telegram list/topic command failure. */
export function telegramCommandErrorText(
  t: TFunction,
  error: TelegramCommandError | null,
): string | null {
  if (error === null) return null;
  if (isTelegramManifestErrorCode(error.code)) {
    return t(manifestErrorKey(error.code));
  }
  if (error.code === "flood_wait") {
    const seconds = floodWaitSeconds(error);
    return seconds === null
      ? t("telegram.errors.generic")
      : t("telegram.errors.flood_wait", { seconds });
  }
  return error.code in LIST_ERROR_I18N_KEYS
    ? t(LIST_ERROR_I18N_KEYS[error.code as TelegramLoginErrorCode])
    : t("telegram.errors.generic");
}

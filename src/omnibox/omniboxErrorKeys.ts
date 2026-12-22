import type { OmniboxErrorCode } from "./resolveOmnibox";

export const OMNIBOX_ERROR_I18N_KEYS = {
  invalidId: "omnibox.error_invalid_id",
  unsupportedLink: "omnibox.error_unsupported_link",
  notFound: "omnibox.error_not_found",
  permission: "omnibox.error_permission",
  trashed: "omnibox.error_trashed",
  network: "omnibox.error_network",
  unauthenticated: "omnibox.error_unauthenticated",
  telegramUnauthenticated: "omnibox.error_telegram_unauthenticated",
  telegramNotConfigured: "omnibox.error_telegram_not_configured",
  telegramNotFound: "omnibox.error_telegram_not_found",
  telegramForbidden: "omnibox.error_telegram_forbidden",
} as const satisfies Record<OmniboxErrorCode, string>;

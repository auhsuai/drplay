import type { TelegramProfile } from "../../../utils/telegram";

export interface TelegramLoginDialogProps {
  open: boolean;
  onClose: () => void;
  onConnected: (profile: TelegramProfile) => void;
}

export type Step = "phone" | "code" | "password";

export type TelegramErrorKey =
  | "telegram.errors.invalid_phone"
  | "telegram.errors.invalid_code"
  | "telegram.errors.code_expired"
  | "telegram.errors.password_invalid"
  | "telegram.errors.flood_wait"
  | "telegram.errors.network"
  | "telegram.errors.sign_up_required"
  | "telegram.errors.restart_required"
  | "telegram.errors.server_error"
  | "telegram.errors.not_configured"
  | "telegram.errors.io_error"
  | "telegram.errors.generic";

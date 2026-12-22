import { X } from "lucide-react";
import { useTranslation } from "react-i18next";
import "flag-icons/css/flag-icons.min.css";
import type { TelegramLoginDialogProps } from "./types";
export type { TelegramLoginDialogProps } from "./types";
import { LoginFormSteps } from "./LoginFormSteps";
import { useTelegramLogin } from "./useTelegramLogin";
import {
  MODAL_BACKDROP_CLASS,
  ModalPortal,
} from "../../components/ModalPortal";

export function TelegramLoginDialog({
  open,
  onClose,
  onConnected,
}: TelegramLoginDialogProps) {
  const { t } = useTranslation();
  const state = useTelegramLogin({ open, onClose, onConnected }, t);
  if (!open) return null;
  const { titleId, step, handleClose } = state;

  return (
    <ModalPortal>
      <div className={`${MODAL_BACKDROP_CLASS} px-4`} role="presentation">
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          className="bg-white dark:bg-[#1a1b1e] rounded-2xl p-6 w-full max-w-md shadow-2xl flex flex-col gap-5 animate-in zoom-in-95 duration-200"
        >
          <div className="flex items-start justify-between gap-3">
            <div>
              <h2
                id={titleId}
                className="text-lg font-bold text-gray-900 dark:text-white"
              >
                {step === "password"
                  ? t("telegram.two_factor_title")
                  : t("telegram.title")}
              </h2>
              {step === "phone" && (
                <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
                  {t("telegram.subtitle")}
                </p>
              )}
              {step === "password" && (
                <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
                  {t("telegram.two_factor_subtitle")}
                </p>
              )}
            </div>
            <button
              type="button"
              onClick={handleClose}
              aria-label={t("common.close")}
              className="text-gray-400 hover:text-gray-900 dark:hover:text-white p-1 rounded-full transition-colors disabled:opacity-50"
            >
              <X className="w-5 h-5" />
            </button>
          </div>

          <LoginFormSteps t={t} state={state} />
        </div>
      </div>
    </ModalPortal>
  );
}

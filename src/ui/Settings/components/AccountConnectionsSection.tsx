import { useRef, useState } from "react";
import { LoaderCircle, LogOut } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/react/shallow";
import { useAuthStore } from "../../../store/authStore";
import {
  isGoogleAccountId,
  telegramAccountId,
} from "../../../utils/accountIds";
import type { TelegramProfile } from "../../../utils/telegram";
import { captureError } from "../../../utils/errorLog";
import {
  showErrorToast,
  showInfoToast,
  showSuccessToast,
} from "../../../utils/simpleToast";
import { TelegramLoginDialog } from "../../Telegram/TelegramLoginDialog";
import { SourceIcon } from "../../components/SourceIcon";
import { SETTINGS_ROW_CLASS, SettingsGroupHeader } from "./SettingsGroupHeader";

const MODULE = "AccountConnectionsSection";
const TIMEOUT_MATCH = /timeout|timed out/;

const PRIMARY_BUTTON_CLASS =
  "px-5 py-2.5 bg-brand-primary hover:bg-brand-hover text-white rounded-xl text-sm font-medium transition-all transform active:scale-95 shadow-sm border border-transparent flex items-center gap-2 disabled:opacity-50 disabled:cursor-not-allowed";
// Same control as the sidebar sign-out button (UserProfileSection).
const SIGN_OUT_BUTTON_CLASS =
  "p-2 text-gray-400 hover:text-red-500 hover:bg-red-50 dark:hover:bg-red-500/10 rounded-lg transition-colors shrink-0";
const ACTIVE_LIBRARY_LABEL_CLASS =
  "w-full px-5 py-2.5 border border-transparent rounded-xl flex items-center justify-center text-sm font-medium text-brand-text whitespace-nowrap";
const SWITCH_BUTTON_CLASS = `${PRIMARY_BUTTON_CLASS} w-full justify-center whitespace-nowrap`;
const ACCOUNT_ROW_CLASS = `${SETTINGS_ROW_CLASS} min-h-[60px]`;
const ROW_ACTIONS_CLASS = "flex items-center gap-2 shrink-0";
// Fixed width shared by the column and the Use this library button (w-full).
// Active library fills the same w-full box with the button's padding, border,
// and font metrics so both labels center in the exact same rectangle; the
// disconnect slot stays a separate fixed column so icons line up across rows.
const ACTION_COLUMN_CLASS = "flex w-40 shrink-0 items-center justify-end";
const DISCONNECT_SLOT_CLASS = "flex w-8 shrink-0 items-center justify-end";

type BusyAction =
  | "google-connect"
  | "google-disconnect"
  | "telegram-disconnect"
  | "switch"
  | null;

export interface AccountConnectionsSectionProps {
  onConnectGoogle?:
    ((onError?: (error: unknown) => void) => Promise<unknown>) | undefined;
  onConnectTelegramSuccess?: ((profile: TelegramProfile) => void) | undefined;
  onDisconnectGoogle?: (() => Promise<void>) | undefined;
  onDisconnectTelegram?: (() => Promise<void>) | undefined;
  onSwitchActiveAccount?: ((accountId: string) => boolean) | undefined;
}

function describeError(error: unknown): string {
  const name = error instanceof Error ? error.name : typeof error;
  const message = error instanceof Error ? error.message : String(error);
  return `${name}: ${message}`;
}

function initialOf(name: string): string {
  const trimmed = name.trim();
  return trimmed.length > 0 ? trimmed.charAt(0).toUpperCase() : "?";
}

function ProfileAvatar({
  name,
  picture,
  alt,
  service,
}: {
  name: string;
  picture: string;
  alt: string;
  service?: "google" | "telegram" | undefined;
}) {
  const [failedPicture, setFailedPicture] = useState<string | null>(null);
  // Reset failure when the picture URL changes (partial cleanup also matters
  // when a provider reconnects with a fresh avatar).
  if (failedPicture !== null && failedPicture !== picture) {
    setFailedPicture(null);
  }
  if (picture.length > 0 && failedPicture !== picture) {
    return (
      <img
        src={picture}
        alt={alt}
        referrerPolicy="no-referrer"
        onError={() => {
          setFailedPicture(picture);
        }}
        className="w-10 h-10 rounded-full bg-gray-100 dark:bg-gray-800 object-cover shrink-0"
      />
    );
  }
  return (
    <div className="w-10 h-10 rounded-full bg-brand-primary/20 flex items-center justify-center shrink-0">
      {service ? (
        <SourceIcon
          source={service}
          className="w-6 h-6 text-brand-text"
          label={alt}
        />
      ) : (
        <span className="text-brand-text font-bold">{initialOf(name)}</span>
      )}
    </div>
  );
}

/**
 * "Accounts & connections" Settings group: shows both sign-in sources, lets
 * the user connect/disconnect each one, and picks the active library when both
 * are connected. Actions are injected from App's single `useAuth()` instance so
 * mounting this section never hydrates or registers listeners a second time.
 */
export function AccountConnectionsSection({
  onConnectGoogle,
  onConnectTelegramSuccess,
  onDisconnectGoogle,
  onDisconnectTelegram,
  onSwitchActiveAccount,
}: AccountConnectionsSectionProps) {
  const { t } = useTranslation();
  const {
    googleConnected,
    googleProfile,
    telegramConnected,
    telegramProfile,
    activeAccountId,
  } = useAuthStore(
    useShallow((state) => ({
      googleConnected: state.googleConnected,
      googleProfile: state.googleProfile,
      telegramConnected: state.telegramConnected,
      telegramProfile: state.telegramProfile,
      activeAccountId: state.activeAccountId,
    })),
  );

  const [busy, setBusy] = useState<BusyAction>(null);
  const busyRef = useRef(false);
  const [telegramDialogOpen, setTelegramDialogOpen] = useState(false);

  const handleGoogleError = (error: unknown) => {
    const errStr = String(error);
    const detail = describeError(error);
    if (errStr.includes("cancel")) {
      showInfoToast(t("login.cancelled"));
      void captureError({
        level: "warn",
        source: MODULE,
        kind: "login-cancelled",
        message: `login-cancelled: ${detail}`,
      });
    } else if (TIMEOUT_MATCH.test(errStr)) {
      showErrorToast(t("login.timeout_error"));
      void captureError({
        level: "warn",
        source: MODULE,
        kind: "login-timeout",
        message: `login-timeout: ${detail}`,
      });
    } else {
      showErrorToast(t("login.failed"));
      void captureError({
        level: "error",
        source: MODULE,
        kind: "login-failed",
        message: `login-failed: ${detail}`,
      });
    }
  };

  const handleConnectGoogle = async () => {
    if (busyRef.current || !onConnectGoogle) return;
    busyRef.current = true;
    setBusy("google-connect");
    try {
      const token = await onConnectGoogle(handleGoogleError);
      if (token) {
        showSuccessToast(t("settings.account.google_connected"));
      }
    } catch (error) {
      handleGoogleError(error);
    } finally {
      busyRef.current = false;
      setBusy(null);
    }
  };

  const handleDisconnectGoogle = async () => {
    if (busyRef.current || !onDisconnectGoogle) return;
    busyRef.current = true;
    setBusy("google-disconnect");
    try {
      await onDisconnectGoogle();
    } catch (error) {
      showErrorToast(t("settings.account.disconnect_google_failed"));
      void captureError({
        level: "error",
        source: MODULE,
        kind: "disconnect-google-failed",
        message: `disconnect-google-failed: ${describeError(error)}`,
      });
    } finally {
      busyRef.current = false;
      setBusy(null);
    }
  };

  const handleDisconnectTelegram = async () => {
    if (busyRef.current || !onDisconnectTelegram) return;
    busyRef.current = true;
    setBusy("telegram-disconnect");
    try {
      await onDisconnectTelegram();
    } catch (error) {
      showErrorToast(t("settings.account.disconnect_telegram_failed"));
      void captureError({
        level: "error",
        source: MODULE,
        kind: "disconnect-telegram-failed",
        message: `disconnect-telegram-failed: ${describeError(error)}`,
      });
    } finally {
      busyRef.current = false;
      setBusy(null);
    }
  };

  const handleTelegramConnected = (profile: TelegramProfile) => {
    if (!onConnectTelegramSuccess) return;
    onConnectTelegramSuccess(profile);
    showSuccessToast(t("settings.account.telegram_connected"));
  };

  const switchActive = (accountId: string, provider: "google" | "telegram") => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy("switch");
    try {
      const switched = onSwitchActiveAccount
        ? onSwitchActiveAccount(accountId)
        : useAuthStore.getState().switchActiveAccount(accountId);
      if (!switched) {
        showErrorToast(t("settings.account.switch_account_failed"));
        void captureError({
          level: "warn",
          source: MODULE,
          kind: "switch-account-failed",
          message: `switch-account-failed: ${provider}`,
        });
      }
    } catch (error) {
      showErrorToast(t("settings.account.switch_account_failed"));
      void captureError({
        level: "error",
        source: MODULE,
        kind: "switch-account-failed",
        message: `switch-account-failed: ${describeError(error)}`,
      });
    } finally {
      busyRef.current = false;
      setBusy(null);
    }
  };

  const googleEmail = googleProfile?.email.trim() ?? "";
  const googleAccountId = isGoogleAccountId(googleEmail) ? googleEmail : null;
  const googleName = googleProfile?.name.trim() ?? "";
  const googleTitle =
    googleConnected && googleName.length > 0
      ? googleName
      : t("settings.account.google");
  const googleDetails =
    googleConnected && googleEmail.length > 0 ? googleEmail : null;

  const telegramAccountIdValue = telegramProfile
    ? telegramAccountId(telegramProfile.id)
    : null;
  const telegramName = telegramProfile?.fullName.trim() ?? "";
  const telegramTitle =
    telegramConnected && telegramName.length > 0
      ? telegramName
      : t("settings.account.telegram");
  const telegramDetails =
    telegramConnected && telegramProfile?.username
      ? `@${telegramProfile.username}`
      : null;

  const bothConnected = googleConnected && telegramConnected;
  const googleIsActive =
    activeAccountId !== null &&
    (googleAccountId !== null
      ? activeAccountId === googleAccountId
      : isGoogleAccountId(activeAccountId));
  const telegramIsActive =
    activeAccountId !== null &&
    telegramAccountIdValue !== null &&
    activeAccountId === telegramAccountIdValue;
  const isBusy = busy !== null;

  return (
    <>
      <SettingsGroupHeader
        title={t("settings.account.title")}
        description={t("settings.account.description")}
      />

      <div className={ACCOUNT_ROW_CLASS} data-testid="account-row-google">
        <div className="flex items-center gap-4 min-w-0">
          <ProfileAvatar
            name={googleTitle}
            picture={googleConnected ? (googleProfile?.picture ?? "") : ""}
            alt={t("common.profile_alt")}
            service={googleConnected ? undefined : "google"}
          />
          <div className="min-w-0">
            <p className="text-base font-semibold text-gray-900 dark:text-gray-100 truncate">
              {googleTitle}
            </p>
            {googleDetails ? (
              <p className="text-sm text-gray-500 dark:text-gray-400 truncate">
                {googleDetails}
              </p>
            ) : null}
            {!googleConnected ? (
              <p className="text-xs text-gray-500 dark:text-gray-400">
                {t("settings.account.status_not_connected")}
              </p>
            ) : null}
          </div>
        </div>

        <div className={ROW_ACTIONS_CLASS} data-testid="account-row-actions">
          <div
            className={ACTION_COLUMN_CLASS}
            data-testid="account-action-column"
          >
            {bothConnected && googleIsActive ? (
              <span className={ACTIVE_LIBRARY_LABEL_CLASS}>
                {t("settings.account.active_library")}
              </span>
            ) : bothConnected && googleAccountId !== null ? (
              <button
                type="button"
                disabled={isBusy}
                onClick={() => {
                  switchActive(googleAccountId, "google");
                }}
                className={SWITCH_BUTTON_CLASS}
              >
                {t("settings.account.use_this_library")}
              </button>
            ) : !googleConnected ? (
              <button
                type="button"
                disabled={isBusy || !onConnectGoogle}
                onClick={() => {
                  void handleConnectGoogle();
                }}
                className={PRIMARY_BUTTON_CLASS}
              >
                {busy === "google-connect" && (
                  <LoaderCircle className="w-4 h-4 animate-spin" />
                )}
                {busy === "google-connect"
                  ? t("settings.account.connecting")
                  : t("settings.account.connect")}
              </button>
            ) : null}
          </div>

          {googleConnected ? (
            <div
              className={DISCONNECT_SLOT_CLASS}
              data-testid="account-disconnect-slot"
            >
              <button
                type="button"
                disabled={isBusy}
                onClick={() => {
                  void handleDisconnectGoogle();
                }}
                className={SIGN_OUT_BUTTON_CLASS}
                title={t("sidebar.log_out")}
              >
                {busy === "google-disconnect" ? (
                  <LoaderCircle className="w-4 h-4 animate-spin" />
                ) : (
                  <LogOut className="w-4 h-4" />
                )}
              </button>
            </div>
          ) : null}
        </div>
      </div>

      <div className={ACCOUNT_ROW_CLASS} data-testid="account-row-telegram">
        <div className="flex items-center gap-4 min-w-0">
          <ProfileAvatar
            name={telegramTitle}
            picture={
              telegramConnected ? (telegramProfile?.avatarDataUrl ?? "") : ""
            }
            alt={t("common.profile_alt")}
            service={telegramConnected ? undefined : "telegram"}
          />
          <div className="min-w-0">
            <p className="text-base font-semibold text-gray-900 dark:text-gray-100 truncate">
              {telegramTitle}
            </p>
            {telegramDetails ? (
              <p className="text-sm text-gray-500 dark:text-gray-400 truncate">
                {telegramDetails}
              </p>
            ) : null}
            {!telegramConnected ? (
              <p className="text-xs text-gray-500 dark:text-gray-400">
                {t("settings.account.status_not_connected")}
              </p>
            ) : null}
          </div>
        </div>

        <div className={ROW_ACTIONS_CLASS} data-testid="account-row-actions">
          <div
            className={ACTION_COLUMN_CLASS}
            data-testid="account-action-column"
          >
            {bothConnected && telegramIsActive ? (
              <span className={ACTIVE_LIBRARY_LABEL_CLASS}>
                {t("settings.account.active_library")}
              </span>
            ) : bothConnected && telegramAccountIdValue !== null ? (
              <button
                type="button"
                disabled={isBusy}
                onClick={() => {
                  switchActive(telegramAccountIdValue, "telegram");
                }}
                className={SWITCH_BUTTON_CLASS}
              >
                {t("settings.account.use_this_library")}
              </button>
            ) : !telegramConnected ? (
              <button
                type="button"
                disabled={isBusy || !onConnectTelegramSuccess}
                onClick={() => {
                  setTelegramDialogOpen(true);
                }}
                className={PRIMARY_BUTTON_CLASS}
              >
                {t("settings.account.connect")}
              </button>
            ) : null}
          </div>

          {telegramConnected ? (
            <div
              className={DISCONNECT_SLOT_CLASS}
              data-testid="account-disconnect-slot"
            >
              <button
                type="button"
                disabled={isBusy}
                onClick={() => {
                  void handleDisconnectTelegram();
                }}
                className={SIGN_OUT_BUTTON_CLASS}
                title={t("sidebar.log_out")}
              >
                {busy === "telegram-disconnect" ? (
                  <LoaderCircle className="w-4 h-4 animate-spin" />
                ) : (
                  <LogOut className="w-4 h-4" />
                )}
              </button>
            </div>
          ) : null}
        </div>
      </div>

      <TelegramLoginDialog
        open={telegramDialogOpen}
        onClose={() => {
          setTelegramDialogOpen(false);
        }}
        onConnected={handleTelegramConnected}
      />
    </>
  );
}

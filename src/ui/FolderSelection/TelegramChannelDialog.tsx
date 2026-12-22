import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  Check,
  LoaderCircle,
  Megaphone,
  MessageCircle,
  Users,
  X,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { captureError } from "../../utils/errorLog";
import type { RootFolder } from "../../utils/rootFolders";
import {
  listTelegramChats,
  normalizeTelegramError,
  type TelegramChat,
  type TelegramChatKind,
  type TelegramCommandError,
  type TelegramLoginErrorCode,
} from "../../utils/telegram";
import {
  PRIMARY_BUTTON_CLASS,
  SECONDARY_BUTTON_CLASS,
} from "../components/folderDialogButtonStyles";
import { MODAL_BACKDROP_CLASS, ModalPortal } from "../components/ModalPortal";
import { FolderSearchInput } from "./FolderSearchInput";

const TELEGRAM_DIALOG_SOURCE = "TelegramChannelDialog";
const TITLE_ID = "telegram-channel-title";
const INPUT_CLASS =
  "w-full bg-gray-100 dark:bg-[#25262a] hover:bg-gray-200/70 dark:hover:bg-[#2c2d32] focus:bg-gray-200 dark:focus:bg-[#2c2d32] text-gray-900 dark:text-white text-sm rounded-xl px-4 py-3 outline-none transition-all duration-300 placeholder:text-gray-400 dark:placeholder:text-gray-500";

type LoadStatus = "loading" | "loaded" | "error";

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

const KIND_I18N_KEYS = {
  channel: "telegram_channel.kind_channel",
  group: "telegram_channel.kind_group",
  unknown: "telegram_channel.kind_unknown",
} as const satisfies Record<TelegramChatKind, string>;

const KIND_ICONS: Record<TelegramChatKind, typeof Megaphone> = {
  channel: Megaphone,
  group: Users,
  unknown: MessageCircle,
};

export interface TelegramChannelDialogProps {
  onConfirm: (root: RootFolder) => void;
  onCancel: () => void;
}

function logDialogFailure(operation: string, reason: string): void {
  void captureError({
    level: "warn",
    source: TELEGRAM_DIALOG_SOURCE,
    message: `telegram-channel-${operation}-failed: ${reason}`,
  });
}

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

export function TelegramChannelDialog({
  onConfirm,
  onCancel,
}: TelegramChannelDialogProps) {
  const { t } = useTranslation();
  const aliasId = useId();
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [status, setStatus] = useState<LoadStatus>("loading");
  const [chats, setChats] = useState<TelegramChat[]>([]);
  const [error, setError] = useState<TelegramCommandError | null>(null);
  const [selectedChat, setSelectedChat] = useState<TelegramChat | null>(null);
  const [alias, setAlias] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [reloadKey, setReloadKey] = useState(0);
  const requestSeqRef = useRef(0);

  useEffect(() => {
    const seq = ++requestSeqRef.current;
    listTelegramChats()
      .then((result) => {
        if (seq !== requestSeqRef.current) return;
        setChats(result);
        setStatus("loaded");
      })
      .catch((err: unknown) => {
        if (seq !== requestSeqRef.current) return;
        const normalized = normalizeTelegramError(err);
        logDialogFailure("list", normalized.code);
        setError(normalized);
        setStatus("error");
      });
    return () => {
      requestSeqRef.current += 1;
    };
  }, [reloadKey]);

  const handleRetry = () => {
    setStatus("loading");
    setError(null);
    setSelectedChat(null);
    setAlias("");
    setReloadKey((value) => value + 1);
  };

  const handleCancel = useCallback(() => {
    requestSeqRef.current += 1;
    onCancel();
  }, [onCancel]);

  useEffect(() => {
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      handleCancel();
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [handleCancel]);

  const selectChat = (chat: TelegramChat) => {
    if (selectedChat?.peerId === chat.peerId) return;
    setSelectedChat(chat);
    setAlias(chat.title);
  };

  const trimmedAlias = alias.trim();
  const canConfirm = selectedChat !== null && trimmedAlias !== "";
  const trimmedQuery = searchQuery.trim().toLowerCase();
  const visibleChats =
    trimmedQuery === ""
      ? chats
      : chats.filter((chat) => chat.title.toLowerCase().includes(trimmedQuery));

  const handleConfirm = () => {
    if (selectedChat === null || trimmedAlias === "") return;
    const username = selectedChat.username?.trim();
    onConfirm({
      id: `telegram-${selectedChat.peerId}`,
      name: trimmedAlias,
      source: "telegram",
      telegramPeerId: selectedChat.peerId,
      ...(selectedChat.forum ? { telegramForum: true } : {}),
      ...(username !== undefined && username !== ""
        ? { telegramUsername: username }
        : {}),
    });
  };

  let errorText: string | null = null;
  if (error !== null) {
    if (error.code === "flood_wait") {
      const seconds = floodWaitSeconds(error);
      errorText =
        seconds === null
          ? t("telegram.errors.generic")
          : t("telegram.errors.flood_wait", { seconds });
    } else {
      errorText =
        error.code in LIST_ERROR_I18N_KEYS
          ? t(LIST_ERROR_I18N_KEYS[error.code as TelegramLoginErrorCode])
          : t("telegram.errors.generic");
    }
  }

  return (
    <ModalPortal>
      <div
        className={`${MODAL_BACKDROP_CLASS} px-4`}
        role="presentation"
        onClick={(event) => {
          if (event.target === event.currentTarget) handleCancel();
        }}
      >
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby={TITLE_ID}
          className="bg-white dark:bg-[#1a1b1e] rounded-2xl p-6 w-full max-w-md shadow-2xl flex flex-col gap-5 animate-in zoom-in-95 duration-200"
        >
          <div className="flex items-start justify-between gap-3">
            <div>
              <h3
                id={TITLE_ID}
                className="text-lg font-bold text-gray-900 dark:text-white"
              >
                {t("telegram_channel.title")}
              </h3>
              <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
                {t("telegram_channel.subtitle")}
              </p>
            </div>
            <button
              type="button"
              onClick={handleCancel}
              aria-label={t("common.close")}
              className="text-gray-400 hover:text-gray-900 dark:hover:text-white p-1 rounded-full transition-colors"
            >
              <X className="w-5 h-5" />
            </button>
          </div>

          <div className="flex flex-col gap-4 min-h-24">
            {status === "loading" && (
              <p
                role="status"
                className="flex items-center gap-2 text-sm text-gray-500 dark:text-gray-400"
              >
                <LoaderCircle
                  className="w-4 h-4 animate-spin"
                  aria-hidden="true"
                />
                {t("telegram_channel.loading")}
              </p>
            )}

            {status === "error" && errorText !== null && (
              <div className="flex flex-col gap-3">
                <p
                  role="alert"
                  className="text-sm text-red-600 dark:text-red-400"
                >
                  {errorText}
                </p>
                <button
                  type="button"
                  onClick={handleRetry}
                  className={`${SECONDARY_BUTTON_CLASS} self-start`}
                >
                  {t("common.retry")}
                </button>
              </div>
            )}

            {status === "loaded" && chats.length === 0 && (
              <p className="text-sm text-gray-500 dark:text-gray-400">
                {t("telegram_channel.empty")}
              </p>
            )}

            {status === "loaded" && chats.length > 0 && (
              <>
                <FolderSearchInput
                  value={searchQuery}
                  onChange={setSearchQuery}
                  inputRef={searchInputRef}
                />

                {visibleChats.length === 0 ? (
                  <p className="text-sm text-gray-500 dark:text-gray-400">
                    {t("telegram_channel.no_results")}
                  </p>
                ) : (
                  <div className="flex flex-col gap-2 max-h-64 overflow-y-auto">
                    {visibleChats.map((chat) => {
                      const selected = selectedChat?.peerId === chat.peerId;
                      const KindIcon = KIND_ICONS[chat.kind];
                      return (
                        <button
                          key={chat.peerId}
                          type="button"
                          aria-pressed={selected}
                          data-testid={`telegram-chat-${chat.peerId}`}
                          onClick={() => {
                            selectChat(chat);
                          }}
                          className={`flex items-center gap-3 p-3 rounded-xl text-left transition-colors ${
                            selected
                              ? "bg-brand-primary/10 text-brand-text"
                              : "bg-[#F8F9FA] dark:bg-[#202124] hover:bg-gray-100 dark:hover:bg-[#2a2b2f] text-gray-800 dark:text-gray-200"
                          }`}
                        >
                          <KindIcon
                            className="w-5 h-5 shrink-0 text-sky-500"
                            aria-hidden="true"
                          />
                          <span className="min-w-0 flex-1 flex flex-col">
                            <span className="truncate text-sm font-medium">
                              {chat.title}
                            </span>
                            <span className="text-xs opacity-70">
                              {t(KIND_I18N_KEYS[chat.kind])}
                            </span>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}

                {selectedChat !== null && (
                  <div className="flex flex-col gap-1.5">
                    <label
                      htmlFor={aliasId}
                      className="text-sm font-medium text-gray-700 dark:text-gray-300"
                    >
                      {t("telegram_channel.alias_label")}
                    </label>
                    <input
                      id={aliasId}
                      type="text"
                      value={alias}
                      onChange={(event) => {
                        setAlias(event.target.value);
                      }}
                      placeholder={t("telegram_channel.alias_placeholder")}
                      spellCheck={false}
                      className={INPUT_CLASS}
                    />
                  </div>
                )}
              </>
            )}
          </div>

          <div className="flex items-center justify-end gap-3 mt-2">
            <button
              type="button"
              onClick={handleCancel}
              className={SECONDARY_BUTTON_CLASS}
            >
              {t("folder_selection.cancel")}
            </button>
            <button
              type="button"
              disabled={!canConfirm}
              onClick={handleConfirm}
              className={PRIMARY_BUTTON_CLASS}
            >
              <Check className="w-4 h-4" />
              {t("folder_selection.confirm")}
            </button>
          </div>
        </div>
      </div>
    </ModalPortal>
  );
}

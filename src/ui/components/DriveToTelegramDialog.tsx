import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  Bookmark,
  Check,
  LoaderCircle,
  Megaphone,
  MessageCircle,
  Users,
  X,
} from "lucide-react";
import { useTranslation } from "react-i18next";

import { captureError } from "../../utils/errorLog";
import {
  listTelegramChats,
  listTelegramForumTopics,
  normalizeTelegramError,
  type TelegramChat,
  type TelegramChatKind,
  type TelegramCommandError,
  type TelegramForumTopic,
} from "../../utils/telegram";
import type { DriveToTelegramTarget } from "../../utils/uploadJobTypes";
import { telegramCommandErrorText } from "../telegramCommandErrorText";
import {
  PRIMARY_BUTTON_CLASS,
  SECONDARY_BUTTON_CLASS,
} from "./folderDialogButtonStyles";
import { MODAL_BACKDROP_CLASS, ModalPortal } from "./ModalPortal";
import { FolderSearchInput } from "../FolderSelection/FolderSearchInput";

const DIALOG_SOURCE = "DriveToTelegramDialog";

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

type LoadStatus = "loading" | "loaded" | "error";
type Selection =
  { kind: "saved" } | { kind: "chat"; chat: TelegramChat } | null;

export interface DriveToTelegramDialogProps {
  onSelect: (target: DriveToTelegramTarget) => void;
  onCancel: () => void;
}

function logDialogFailure(operation: string, reason: string): void {
  void captureError({
    level: "warn",
    source: DIALOG_SOURCE,
    message: `drive-to-telegram-${operation}-failed: ${reason}`,
  });
}

/** Minimal target picker for Drive -> Telegram copy: Saved Messages, a joined
 *  chat, or a forum topic inside it. Mirrors TelegramChannelDialog styling. */
export function DriveToTelegramDialog({
  onSelect,
  onCancel,
}: DriveToTelegramDialogProps) {
  const { t } = useTranslation();
  const titleId = useId();
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [status, setStatus] = useState<LoadStatus>("loading");
  const [chats, setChats] = useState<TelegramChat[]>([]);
  const [error, setError] = useState<TelegramCommandError | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [selection, setSelection] = useState<Selection>(null);
  const [topicsStatus, setTopicsStatus] = useState<LoadStatus>("loaded");
  const [topics, setTopics] = useState<TelegramForumTopic[]>([]);
  const [topicsError, setTopicsError] = useState<TelegramCommandError | null>(
    null,
  );
  const [selectedTopicId, setSelectedTopicId] = useState<number | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const requestSeqRef = useRef(0);
  const topicSeqRef = useRef(0);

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
        logDialogFailure("list-chats", normalized.code);
        setError(normalized);
        setStatus("error");
      });
    return () => {
      requestSeqRef.current += 1;
      topicSeqRef.current += 1;
    };
  }, [reloadKey]);

  const resetTopics = () => {
    topicSeqRef.current += 1;
    setTopicsStatus("loaded");
    setTopics([]);
    setTopicsError(null);
    setSelectedTopicId(null);
  };

  const handleSelectSaved = () => {
    resetTopics();
    setSelection({ kind: "saved" });
  };

  const handleSelectChat = (chat: TelegramChat) => {
    resetTopics();
    setSelection({ kind: "chat", chat });
    if (!chat.forum) return;
    const seq = ++topicSeqRef.current;
    setTopicsStatus("loading");
    listTelegramForumTopics(chat.peerId)
      .then((result) => {
        if (seq !== topicSeqRef.current) return;
        setTopics(result);
        setTopicsStatus("loaded");
      })
      .catch((err: unknown) => {
        if (seq !== topicSeqRef.current) return;
        const normalized = normalizeTelegramError(err);
        logDialogFailure("list-topics", normalized.code);
        setTopicsError(normalized);
        setTopicsStatus("error");
      });
  };

  const handleCancel = useCallback(() => {
    requestSeqRef.current += 1;
    topicSeqRef.current += 1;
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

  const handleRetry = () => {
    resetTopics();
    setStatus("loading");
    setError(null);
    setSelection(null);
    setSearchQuery("");
    setReloadKey((value) => value + 1);
  };

  const trimmedQuery = searchQuery.trim().toLowerCase();
  const visibleChats =
    trimmedQuery === ""
      ? chats
      : chats.filter((chat) => chat.title.toLowerCase().includes(trimmedQuery));
  const chatsErrorText = telegramCommandErrorText(t, error);
  const topicsErrorText = telegramCommandErrorText(t, topicsError);
  const selectedChat = selection?.kind === "chat" ? selection.chat : null;
  const canConfirm = selection !== null;

  const handleConfirm = () => {
    if (selection === null) return;
    if (selection.kind === "saved") {
      onSelect({
        peerId: "self",
        targetName: t("drive_to_telegram.saved_messages"),
      });
      return;
    }
    const chat = selection.chat;
    const topic =
      selectedTopicId !== null
        ? topics.find((entry) => entry.id === selectedTopicId)
        : undefined;
    onSelect({
      peerId: chat.peerId,
      ...(selectedTopicId !== null ? { topicId: selectedTopicId } : {}),
      targetName:
        topic !== undefined ? `${chat.title} · ${topic.title}` : chat.title,
    });
  };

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
          aria-labelledby={titleId}
          className="bg-white dark:bg-[#1a1b1e] rounded-2xl p-6 w-full max-w-md shadow-2xl flex flex-col gap-4 animate-in zoom-in-95 duration-200"
        >
          <div className="flex items-start justify-between gap-3">
            <div>
              <h3
                id={titleId}
                className="text-lg font-bold text-gray-900 dark:text-white"
              >
                {t("drive_to_telegram.title")}
              </h3>
              <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
                {t("drive_to_telegram.subtitle")}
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

          <div className="flex flex-col gap-3 min-h-24">
            <button
              type="button"
              data-testid="drive-telegram-target-self"
              aria-pressed={selection?.kind === "saved"}
              onClick={handleSelectSaved}
              className={`flex items-center gap-3 p-3 rounded-xl text-left transition-colors ${
                selection?.kind === "saved"
                  ? "bg-brand-primary/10 text-brand-text"
                  : "bg-[#F8F9FA] dark:bg-[#202124] hover:bg-gray-100 dark:hover:bg-[#2a2b2f] text-gray-800 dark:text-gray-200"
              }`}
            >
              <Bookmark
                className="w-5 h-5 shrink-0 text-brand-primary"
                aria-hidden="true"
              />
              <span className="truncate text-sm font-medium">
                {t("drive_to_telegram.saved_messages")}
              </span>
            </button>

            {status === "loading" && (
              <p
                role="status"
                className="flex items-center gap-2 text-sm text-gray-500 dark:text-gray-400"
              >
                <LoaderCircle
                  className="w-4 h-4 animate-spin"
                  aria-hidden="true"
                />
                {t("drive_to_telegram.loading_chats")}
              </p>
            )}

            {status === "error" && chatsErrorText !== null && (
              <div className="flex flex-col gap-3">
                <p
                  role="alert"
                  className="text-sm text-red-600 dark:text-red-400"
                >
                  {chatsErrorText}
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
                {t("drive_to_telegram.empty")}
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
                    {t("drive_to_telegram.no_results")}
                  </p>
                ) : (
                  <div className="flex flex-col gap-2 max-h-52 overflow-y-auto">
                    {visibleChats.map((chat) => {
                      const selected = selectedChat?.peerId === chat.peerId;
                      const KindIcon = KIND_ICONS[chat.kind];
                      return (
                        <button
                          key={chat.peerId}
                          type="button"
                          data-testid={`drive-telegram-chat-${chat.peerId}`}
                          aria-pressed={selected}
                          onClick={() => {
                            handleSelectChat(chat);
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

                {selectedChat !== null && selectedChat.forum && (
                  <div className="flex flex-col gap-2 border-t border-gray-200 dark:border-[#2a2b2f] pt-3">
                    <p className="text-sm font-medium text-gray-700 dark:text-gray-300">
                      {t("drive_to_telegram.topics_label")}
                    </p>
                    {topicsStatus === "loading" && (
                      <p
                        role="status"
                        className="flex items-center gap-2 text-sm text-gray-500 dark:text-gray-400"
                      >
                        <LoaderCircle
                          className="w-4 h-4 animate-spin"
                          aria-hidden="true"
                        />
                        {t("drive_to_telegram.topics_loading")}
                      </p>
                    )}
                    {topicsStatus === "error" && (
                      <p
                        role="alert"
                        className="text-sm text-red-600 dark:text-red-400"
                      >
                        {topicsErrorText ?? t("drive_to_telegram.topics_error")}
                      </p>
                    )}
                    {topicsStatus === "loaded" && topics.length === 0 && (
                      <p className="text-sm text-gray-500 dark:text-gray-400">
                        {t("drive_to_telegram.topics_empty")}
                      </p>
                    )}
                    <div className="flex flex-col gap-1 max-h-40 overflow-y-auto">
                      <button
                        type="button"
                        data-testid="drive-telegram-topic-general"
                        aria-pressed={selectedTopicId === null}
                        onClick={() => {
                          setSelectedTopicId(null);
                        }}
                        className={`px-3 py-2 rounded-lg text-left text-sm transition-colors ${
                          selectedTopicId === null
                            ? "bg-brand-primary/10 text-brand-text"
                            : "hover:bg-gray-100 dark:hover:bg-[#2a2b2f] text-gray-700 dark:text-gray-300"
                        }`}
                      >
                        {t("drive_to_telegram.topic_general")}
                      </button>
                      {topics.map((topic) => (
                        <button
                          key={topic.id}
                          type="button"
                          data-testid={`drive-telegram-topic-${String(topic.id)}`}
                          aria-pressed={selectedTopicId === topic.id}
                          onClick={() => {
                            setSelectedTopicId(topic.id);
                          }}
                          className={`px-3 py-2 rounded-lg text-left text-sm truncate transition-colors ${
                            selectedTopicId === topic.id
                              ? "bg-brand-primary/10 text-brand-text"
                              : "hover:bg-gray-100 dark:hover:bg-[#2a2b2f] text-gray-700 dark:text-gray-300"
                          }`}
                        >
                          {topic.title}
                        </button>
                      ))}
                    </div>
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
              data-testid="drive-telegram-confirm"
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

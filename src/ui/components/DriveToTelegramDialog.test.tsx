// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import en from "../../locales/en/translation.json";
import { TelegramCommandError, type TelegramChat } from "../../utils/telegram";
import { DriveToTelegramDialog } from "./DriveToTelegramDialog";

vi.mock("react-i18next", () => {
  const resolveKey = (key: string): string | undefined => {
    let acc: unknown = en;
    for (const part of key.split(".")) {
      if (typeof acc === "object" && acc !== null) {
        acc = (acc as Record<string, unknown>)[part];
      } else {
        return undefined;
      }
    }
    return typeof acc === "string" ? acc : undefined;
  };
  return {
    useTranslation: () => ({
      t: (key: string, options?: Record<string, string | number> | string) => {
        const resolved =
          resolveKey(key) ?? (typeof options === "string" ? options : key);
        if (typeof options === "object") {
          return resolved.replace(/\{\{(\w+)\}\}/g, (_, name: string) =>
            String(options[name] ?? `{{${name}}}`),
          );
        }
        return resolved;
      },
    }),
  };
});

const telegramMocks = vi.hoisted(() => ({
  listTelegramChats: vi.fn(),
  listTelegramForumTopics: vi.fn(),
  captureError: vi.fn(),
}));

vi.mock("../../utils/telegram", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../utils/telegram")>();
  return {
    ...actual,
    listTelegramChats: telegramMocks.listTelegramChats,
    listTelegramForumTopics: telegramMocks.listTelegramForumTopics,
  };
});

vi.mock("../../utils/errorLog", () => ({
  captureError: telegramMocks.captureError,
}));

const CHATS: TelegramChat[] = [
  {
    peerId: "-1001",
    title: "Music Group",
    kind: "group",
    username: null,
    forum: false,
  },
  {
    peerId: "-2002",
    title: "Forum Group",
    kind: "group",
    username: null,
    forum: true,
  },
];

const onSelect = vi.fn();
const onCancel = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  telegramMocks.listTelegramChats.mockResolvedValue(CHATS);
  telegramMocks.listTelegramForumTopics.mockResolvedValue([
    {
      id: 77,
      title: "Chill",
      iconColor: null,
      iconEmojiId: null,
      closed: false,
      hidden: false,
    },
  ]);
});

afterEach(() => {
  cleanup();
});

function renderDialog() {
  render(<DriveToTelegramDialog onSelect={onSelect} onCancel={onCancel} />);
}

describe("DriveToTelegramDialog", () => {
  it("offers Saved Messages and confirms peerId self", async () => {
    renderDialog();
    await waitFor(() => {
      expect(screen.getByText("Music Group")).toBeTruthy();
    });

    const confirm = screen.getByTestId("drive-telegram-confirm");
    expect(confirm).toBeDisabled();
    fireEvent.click(screen.getByTestId("drive-telegram-target-self"));
    fireEvent.click(confirm);

    expect(onSelect).toHaveBeenCalledWith({
      peerId: "self",
      targetName: en.drive_to_telegram.saved_messages,
    });
  });

  it("loads forum topics and confirms a chat with the chosen topic id", async () => {
    renderDialog();
    await waitFor(() => {
      expect(screen.getByTestId("drive-telegram-chat--2002")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("drive-telegram-chat--2002"));
    await waitFor(() => {
      expect(screen.getByTestId("drive-telegram-topic-77")).toBeTruthy();
    });
    expect(telegramMocks.listTelegramForumTopics).toHaveBeenCalledWith("-2002");
    fireEvent.click(screen.getByTestId("drive-telegram-topic-77"));
    fireEvent.click(screen.getByTestId("drive-telegram-confirm"));

    expect(onSelect).toHaveBeenCalledWith({
      peerId: "-2002",
      topicId: 77,
      targetName: "Forum Group · Chill",
    });
  });

  it("shows a localized error and retries loading chats", async () => {
    telegramMocks.listTelegramChats
      .mockRejectedValueOnce(new TelegramCommandError("network"))
      .mockResolvedValueOnce(CHATS);
    renderDialog();
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toBe(
        en.telegram.errors.network,
      );
    });
    fireEvent.click(screen.getByRole("button", { name: en.common.retry }));
    await waitFor(() => {
      expect(screen.getByText("Music Group")).toBeTruthy();
    });
  });
});

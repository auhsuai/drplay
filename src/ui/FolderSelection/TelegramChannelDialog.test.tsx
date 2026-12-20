// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TelegramChannelDialog } from "./TelegramChannelDialog";
import {
  listTelegramChats,
  TelegramCommandError,
  type TelegramChat,
} from "../../utils/telegram";
import { captureError } from "../../utils/errorLog";
import en from "../../locales/en/translation.json";
import viLocale from "../../locales/vi/translation.json";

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

vi.mock("../../utils/telegram", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../utils/telegram")>();
  return { ...actual, listTelegramChats: vi.fn() };
});

vi.mock("../../utils/errorLog", () => ({ captureError: vi.fn() }));

const onConfirm = vi.fn();
const onCancel = vi.fn();

const CHATS: TelegramChat[] = [
  {
    peerId: "-1001",
    title: "Music Channel",
    kind: "channel",
    username: null,
    forum: false,
  },
  {
    peerId: "-2002",
    title: "Friends Group",
    kind: "group",
    username: null,
    forum: false,
  },
  {
    peerId: "-3003",
    title: "Mystery Chat",
    kind: "unknown",
    username: null,
    forum: false,
  },
];

beforeEach(() => {
  vi.mocked(listTelegramChats).mockReset();
  vi.mocked(captureError).mockReset();
  onConfirm.mockReset();
  onCancel.mockReset();
});

afterEach(() => {
  cleanup();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function renderDialog() {
  return render(
    <TelegramChannelDialog onConfirm={onConfirm} onCancel={onCancel} />,
  );
}

function confirmButton(): HTMLElement {
  return screen.getByRole("button", { name: en.folder_selection.confirm });
}

function chatButton(title: string): HTMLElement {
  const button = screen.getByText(title).closest<HTMLElement>("button");
  if (button === null) throw new Error(`Chat button not found: ${title}`);
  return button;
}

function aliasInput(): HTMLInputElement {
  return screen.getByRole<HTMLInputElement>("textbox", {
    name: en.telegram_channel.alias_label,
  });
}

function searchInput(): HTMLInputElement {
  return screen.getByPlaceholderText<HTMLInputElement>(en.search_placeholder);
}

async function renderLoadedChats() {
  vi.mocked(listTelegramChats).mockResolvedValue(CHATS);
  const result = renderDialog();
  await waitFor(() => {
    expect(screen.getByText("Music Channel")).toBeTruthy();
  });
  return result;
}

describe("TelegramChannelDialog", () => {
  it("shows loading, then lists only backend chats with kind labels; confirm starts disabled", async () => {
    const pending = deferred<TelegramChat[]>();
    vi.mocked(listTelegramChats).mockImplementation(() => pending.promise);
    renderDialog();

    expect(screen.getByRole("status").textContent).toContain(
      en.telegram_channel.loading,
    );
    expect(listTelegramChats).toHaveBeenCalledTimes(1);
    expect(vi.mocked(listTelegramChats).mock.calls[0]).toEqual([]);
    expect(confirmButton()).toBeDisabled();

    await act(async () => {
      pending.resolve(CHATS);
      await pending.promise;
    });
    await waitFor(() => {
      expect(screen.getByText("Music Channel")).toBeTruthy();
    });
    expect(screen.getByText("Friends Group")).toBeTruthy();
    expect(screen.getByText("Mystery Chat")).toBeTruthy();
    expect(screen.getAllByText(en.telegram_channel.kind_channel)).toHaveLength(
      1,
    );
    expect(screen.getAllByText(en.telegram_channel.kind_group)).toHaveLength(1);
    expect(screen.getAllByText(en.telegram_channel.kind_unknown)).toHaveLength(
      1,
    );
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByLabelText(en.telegram_channel.alias_label)).toBeNull();
    expect(screen.queryAllByRole("textbox")).toHaveLength(1);
    expect(searchInput()).toBeTruthy();
    expect(searchInput().getAttribute("spellcheck")).toBe("false");
    expect(confirmButton()).toBeDisabled();
    expect(listTelegramChats).toHaveBeenCalledTimes(1);
  });

  it("selects a chat, defaults the alias to its title, and confirms the trimmed alias with peer id", async () => {
    await renderLoadedChats();
    fireEvent.click(chatButton("Music Channel"));

    expect(chatButton("Music Channel").getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(chatButton("Friends Group").getAttribute("aria-pressed")).toBe(
      "false",
    );
    expect(aliasInput().value).toBe("Music Channel");
    expect(aliasInput().getAttribute("spellcheck")).toBe("false");
    expect(screen.getAllByRole("textbox")).toHaveLength(2);
    expect(confirmButton()).toBeEnabled();

    fireEvent.change(aliasInput(), { target: { value: "  My Music  " } });
    fireEvent.click(confirmButton());

    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onConfirm).toHaveBeenCalledWith({
      id: "telegram--1001",
      name: "My Music",
      source: "telegram",
      telegramPeerId: "-1001",
    });
    expect(onCancel).not.toHaveBeenCalled();
    expect(listTelegramChats).toHaveBeenCalledTimes(1);
  });

  it("resets the alias to the new title when changing selection, but keeps edits on re-click", async () => {
    await renderLoadedChats();
    fireEvent.click(chatButton("Music Channel"));
    fireEvent.change(aliasInput(), { target: { value: "Custom Alias" } });

    fireEvent.click(chatButton("Friends Group"));
    expect(aliasInput().value).toBe("Friends Group");
    expect(chatButton("Friends Group").getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(chatButton("Music Channel").getAttribute("aria-pressed")).toBe(
      "false",
    );

    fireEvent.change(aliasInput(), { target: { value: "Group Alias" } });
    fireEvent.click(chatButton("Friends Group"));
    expect(aliasInput().value).toBe("Group Alias");

    fireEvent.click(confirmButton());
    expect(onConfirm).toHaveBeenCalledWith({
      id: "telegram--2002",
      name: "Group Alias",
      source: "telegram",
      telegramPeerId: "-2002",
    });
  });

  it("persists the public chat username on the root when the selected chat has one", async () => {
    vi.mocked(listTelegramChats).mockResolvedValue([
      {
        peerId: "-1001",
        title: "Music Channel",
        kind: "channel",
        username: "music_ch",
        forum: false,
      },
    ]);
    renderDialog();
    await waitFor(() => {
      expect(screen.getByText("Music Channel")).toBeTruthy();
    });
    fireEvent.click(chatButton("Music Channel"));
    fireEvent.click(confirmButton());
    expect(onConfirm).toHaveBeenCalledWith({
      id: "telegram--1001",
      name: "Music Channel",
      source: "telegram",
      telegramPeerId: "-1001",
      telegramUsername: "music_ch",
    });
  });

  it("persists the forum marker on a selected forum root", async () => {
    vi.mocked(listTelegramChats).mockResolvedValue([
      {
        peerId: "-1009",
        title: "Music Forum",
        kind: "group",
        username: null,
        forum: true,
      },
    ]);
    renderDialog();
    await waitFor(() => {
      expect(screen.getByText("Music Forum")).toBeTruthy();
    });
    fireEvent.click(chatButton("Music Forum"));
    fireEvent.click(confirmButton());
    expect(onConfirm).toHaveBeenCalledWith({
      id: "telegram--1009",
      name: "Music Forum",
      source: "telegram",
      telegramPeerId: "-1009",
      telegramForum: true,
    });
  });

  it("disables confirm when the alias is blank after trimming", async () => {
    await renderLoadedChats();
    fireEvent.click(chatButton("Music Channel"));
    fireEvent.change(aliasInput(), { target: { value: "   " } });
    expect(confirmButton()).toBeDisabled();
    fireEvent.click(confirmButton());
    expect(onConfirm).not.toHaveBeenCalled();

    fireEvent.change(aliasInput(), { target: { value: "Named" } });
    expect(confirmButton()).toBeEnabled();
  });

  it("shows the short empty state when no joined chats exist", async () => {
    vi.mocked(listTelegramChats).mockResolvedValue([]);
    renderDialog();
    await waitFor(() => {
      expect(screen.getByText(en.telegram_channel.empty)).toBeTruthy();
    });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByLabelText(en.telegram_channel.alias_label)).toBeNull();
    expect(screen.queryByPlaceholderText(en.search_placeholder)).toBeNull();
    expect(confirmButton()).toBeDisabled();
  });

  it("filters joined chats by name case-insensitively as the user types and clearing restores the full list", async () => {
    await renderLoadedChats();
    const input = searchInput();
    expect(input.getAttribute("aria-label")).toBe(en.search_placeholder);

    fireEvent.change(input, { target: { value: "mUsIc" } });
    expect(screen.getByText("Music Channel")).toBeTruthy();
    expect(screen.queryByText("Friends Group")).toBeNull();
    expect(screen.queryByText("Mystery Chat")).toBeNull();

    fireEvent.change(input, { target: { value: "  GROUP  " } });
    expect(screen.getByText("Friends Group")).toBeTruthy();
    expect(screen.queryByText("Music Channel")).toBeNull();
    expect(screen.queryByText("Mystery Chat")).toBeNull();

    fireEvent.click(
      screen.getByRole("button", { name: en.common.clear_search }),
    );
    expect(searchInput().value).toBe("");
    expect(screen.getByText("Music Channel")).toBeTruthy();
    expect(screen.getByText("Friends Group")).toBeTruthy();
    expect(screen.getByText("Mystery Chat")).toBeTruthy();
  });

  it("keeps selection and confirm behavior while filtering", async () => {
    await renderLoadedChats();
    expect(confirmButton()).toBeDisabled();
    fireEvent.change(searchInput(), { target: { value: "music" } });
    expect(confirmButton()).toBeDisabled();

    fireEvent.click(chatButton("Music Channel"));
    expect(aliasInput().value).toBe("Music Channel");
    expect(confirmButton()).toBeEnabled();

    fireEvent.change(searchInput(), { target: { value: "friends" } });
    expect(screen.queryByText("Music Channel")).toBeNull();
    expect(screen.getByText("Friends Group")).toBeTruthy();
    expect(aliasInput().value).toBe("Music Channel");
    expect(confirmButton()).toBeEnabled();

    fireEvent.change(searchInput(), { target: { value: "zzz" } });
    expect(screen.getByText(en.telegram_channel.no_results)).toBeTruthy();
    expect(aliasInput().value).toBe("Music Channel");
    expect(confirmButton()).toBeEnabled();

    fireEvent.click(confirmButton());
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onConfirm).toHaveBeenCalledWith({
      id: "telegram--1001",
      name: "Music Channel",
      source: "telegram",
      telegramPeerId: "-1001",
    });
  });

  it("shows a short empty-result label when no chats match, distinct from the no-joined state", async () => {
    await renderLoadedChats();
    fireEvent.change(searchInput(), { target: { value: "does-not-exist" } });
    expect(screen.getByText(en.telegram_channel.no_results)).toBeTruthy();
    expect(screen.queryByText(en.telegram_channel.empty)).toBeNull();
    expect(screen.queryByText("Music Channel")).toBeNull();
    expect(confirmButton()).toBeDisabled();

    fireEvent.change(searchInput(), { target: { value: "   " } });
    expect(screen.queryByText(en.telegram_channel.no_results)).toBeNull();
    expect(screen.getByText("Music Channel")).toBeTruthy();
    expect(screen.getByText("Friends Group")).toBeTruthy();
    expect(screen.getByText("Mystery Chat")).toBeTruthy();
  });

  it.each([
    ["not_configured", en.telegram.errors.not_configured],
    ["restart_required", en.telegram.errors.restart_required],
    ["network", en.telegram.errors.network],
    ["server_error", en.telegram.errors.server_error],
    ["io_error", en.telegram.errors.io_error],
    ["invalid_code", en.telegram.errors.generic],
  ] as const)(
    "maps Telegram error code %s to its translated message",
    async (code, expected) => {
      vi.mocked(listTelegramChats).mockRejectedValue(
        new TelegramCommandError(code),
      );
      renderDialog();
      await waitFor(() => {
        expect(screen.getByRole("alert").textContent).toBe(expected);
      });
      expect(
        screen.getByRole("button", { name: en.common.retry }),
      ).toBeTruthy();
      expect(screen.queryByText(en.telegram_channel.loading)).toBeNull();
      expect(screen.queryByText(en.telegram_channel.empty)).toBeNull();
      expect(confirmButton()).toBeDisabled();
      expect(captureError).toHaveBeenCalledWith(
        expect.objectContaining({
          level: "warn",
          source: "TelegramChannelDialog",
        }),
      );
    },
  );

  it("shows flood_wait seconds when retryAfterSecs is provided", async () => {
    vi.mocked(listTelegramChats).mockRejectedValue(
      new TelegramCommandError("flood_wait", { retryAfterSecs: 42 }),
    );
    renderDialog();
    const expected = en.telegram.errors.flood_wait.replace("{{seconds}}", "42");
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toBe(expected);
    });
    expect(screen.getByRole("button", { name: en.common.retry })).toBeTruthy();
  });

  it("falls back to the generic message for flood_wait without retryAfterSecs", async () => {
    vi.mocked(listTelegramChats).mockRejectedValue(
      new TelegramCommandError("flood_wait", { retryAfterSecs: null }),
    );
    renderDialog();
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toBe(
        en.telegram.errors.generic,
      );
    });
    expect(screen.getByRole("button", { name: en.common.retry })).toBeTruthy();
  });

  it("retry re-calls listTelegramChats, shows loading again, and recovers to the list", async () => {
    const retryResult = deferred<TelegramChat[]>();
    vi.mocked(listTelegramChats)
      .mockRejectedValueOnce(new TelegramCommandError("network"))
      .mockImplementationOnce(() => retryResult.promise);
    renderDialog();
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toBe(
        en.telegram.errors.network,
      );
    });
    expect(listTelegramChats).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: en.common.retry }));
    expect(listTelegramChats).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("status").textContent).toContain(
      en.telegram_channel.loading,
    );
    expect(screen.queryByRole("alert")).toBeNull();

    await act(async () => {
      retryResult.resolve(CHATS);
      await retryResult.promise;
    });
    await waitFor(() => {
      expect(screen.getByText("Music Channel")).toBeTruthy();
    });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(confirmButton()).toBeDisabled();
  });

  it("cancel button and close X call onCancel without confirming", async () => {
    const first = await renderLoadedChats();
    fireEvent.click(
      screen.getByRole("button", { name: en.folder_selection.cancel }),
    );
    expect(onCancel).toHaveBeenCalledTimes(1);
    first.unmount();

    await renderLoadedChats();
    fireEvent.click(screen.getByRole("button", { name: en.common.close }));
    expect(onCancel).toHaveBeenCalledTimes(2);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("Escape and backdrop click call onCancel", async () => {
    const first = await renderLoadedChats();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onCancel).toHaveBeenCalledTimes(1);
    first.unmount();

    await renderLoadedChats();
    fireEvent.click(screen.getByRole("presentation"));
    expect(onCancel).toHaveBeenCalledTimes(2);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("ignores a late list response after unmount", async () => {
    const pending = deferred<TelegramChat[]>();
    vi.mocked(listTelegramChats).mockImplementation(() => pending.promise);
    const { unmount } = renderDialog();
    unmount();
    await act(async () => {
      pending.resolve(CHATS);
      await pending.promise;
    });
    expect(onConfirm).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
  });
});

describe("TelegramChannelDialog search locale parity", () => {
  it("declares a short empty-result label in both en and vi", () => {
    expect(en.telegram_channel.no_results.trim().length).toBeGreaterThan(0);
    expect(viLocale.telegram_channel.no_results.trim().length).toBeGreaterThan(
      0,
    );
    expect(en.telegram_channel.empty.trim().length).toBeGreaterThan(0);
    expect(viLocale.telegram_channel.empty.trim().length).toBeGreaterThan(0);
    expect(viLocale.telegram_channel.no_results).not.toBe(
      en.telegram_channel.no_results,
    );
  });
});

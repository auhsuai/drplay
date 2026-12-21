// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within, cleanup } from "@testing-library/react";
import { describe, expect, it, vi, afterEach, beforeEach } from "vitest";
import { useAuthStore } from "../../../store/authStore";
import en from "../../../locales/en/translation.json";
import { googleProfile, resetStore, renderSection, googleRow, telegramRow } from "./testUtils";
const testTelegramProfile = vi.hoisted(() => ({
  id: 42,
  firstName: "An",
  lastName: "Nguyen",
  fullName: "An Nguyen",
  username: "an",
  avatarDataUrl: null as string | null,
}));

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

const toastMocks = vi.hoisted(() => ({
  showErrorToast: vi.fn(),
  showInfoToast: vi.fn(),
  showSuccessToast: vi.fn(),
}));
vi.mock("../../../utils/simpleToast", () => toastMocks);

const captureErrorMock = vi.hoisted(() => vi.fn());
vi.mock("../../../utils/errorLog", () => ({
  captureError: captureErrorMock,
}));

vi.mock("../../Telegram/TelegramLoginDialog", () => ({
  TelegramLoginDialog: ({
    open,
    onClose,
    onConnected,
  }: {
    open: boolean;
    onClose: () => void;
    onConnected: (profile: typeof testTelegramProfile) => void;
  }) =>
    open ? (
      <div data-testid="telegram-login-dialog">
        <button
          type="button"
          onClick={() => {
            onConnected(testTelegramProfile);
            onClose();
          }}
        >
          mock-connect-telegram
        </button>
        <button type="button" onClick={onClose}>
          mock-close-telegram
        </button>
      </div>
    ) : null,
}));

describe("AccountConnectionsSection ? layout", () => {
  beforeEach(() => {
    localStorage.clear();
    resetStore();
    toastMocks.showErrorToast.mockReset();
    toastMocks.showInfoToast.mockReset();
    toastMocks.showSuccessToast.mockReset();
    captureErrorMock.mockReset();
    captureErrorMock.mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  it("uses the existing Sign out control instead of an invented Disconnect button", () => {
    resetStore({
      googleConnected: true,
      googleProfile,
      telegramAvailable: true,
      telegramConnected: true,
      telegramProfile: testTelegramProfile,
      activeAccountId: "g@example.com",
    });
    renderSection();

    for (const row of [googleRow(), telegramRow()]) {
      const signOut = within(row).getByRole("button", {
        name: en.sidebar.log_out,
      });
      expect(signOut.getAttribute("title")).toBe(en.sidebar.log_out);
      expect(signOut.className).toBe(
        "p-2 text-gray-400 hover:text-red-500 hover:bg-red-50 dark:hover:bg-red-500/10 rounded-lg transition-colors shrink-0",
      );
    }
    expect(screen.queryByRole("button", { name: /^disconnect$/i })).toBeNull();
  });

  it("styles Use this library like the primary Change folder button and shows Active library as plain matching text", async () => {
    resetStore({
      googleConnected: true,
      googleProfile,
      telegramAvailable: true,
      telegramConnected: true,
      telegramProfile: testTelegramProfile,
      activeAccountId: "g@example.com",
    });
    const props = renderSection();

    const useButton = within(telegramRow()).getByRole("button", {
      name: en.settings.account.use_this_library,
    });
    const useButtonClasses = useButton.className.split(" ");
    const changeFolderClasses =
      "px-5 py-2.5 bg-brand-primary hover:bg-brand-hover text-white rounded-xl text-sm font-medium transition-all transform active:scale-95 shadow-sm border border-transparent flex items-center gap-2".split(
        " ",
      );
    for (const token of changeFolderClasses) {
      expect(useButtonClasses).toContain(token);
    }
    expect(useButton.className).toBe(
      "px-5 py-2.5 bg-brand-primary hover:bg-brand-hover text-white rounded-xl text-sm font-medium transition-all transform active:scale-95 shadow-sm border border-transparent flex items-center gap-2 disabled:opacity-50 disabled:cursor-not-allowed w-full justify-center whitespace-nowrap",
    );
    expect(useButtonClasses).toContain("w-full");

    const activeLabel = within(googleRow()).getByText(
      en.settings.account.active_library,
    );
    const activeClasses = activeLabel.className.split(" ");
    expect(activeClasses).not.toContain("bg-brand-primary/10");
    expect(activeClasses).not.toContain("rounded-full");
    expect(activeClasses).not.toContain("px-2.5");
    expect(activeClasses).not.toContain("py-1");
    expect(activeClasses).not.toContain("text-xs");
    expect(useButtonClasses).toContain("text-sm");
    expect(activeClasses).toContain("text-sm");

    const signOut = within(googleRow()).getByRole("button", {
      name: en.sidebar.log_out,
    });
    expect(signOut.className).toBe(
      "p-2 text-gray-400 hover:text-red-500 hover:bg-red-50 dark:hover:bg-red-500/10 rounded-lg transition-colors shrink-0",
    );
    expect(signOut.querySelector("svg")).not.toBeNull();
    fireEvent.click(signOut);
    await waitFor(() => {
      expect(props.onDisconnectGoogle).toHaveBeenCalledTimes(1);
    });
  });

  it("aligns both rows in one fixed-width right-aligned action column with a shared disconnect column and equal row height", () => {
    resetStore({
      googleConnected: true,
      googleProfile,
      telegramAvailable: true,
      telegramConnected: true,
      telegramProfile: testTelegramProfile,
      activeAccountId: "g@example.com",
    });
    renderSection();

    const rows = [googleRow(), telegramRow()];
    const expectedRowClass =
      "flex items-center justify-between gap-4 px-3 min-h-[60px]";
    const expectedRowActionsClass = "flex items-center gap-2 shrink-0";
    const expectedActionColumnClass =
      "flex w-40 shrink-0 items-center justify-end";
    const expectedDisconnectSlotClass =
      "flex w-8 shrink-0 items-center justify-end";

    for (const row of rows) {
      expect(row.className).toBe(expectedRowClass);
      expect(row.className.split(" ")).toContain("min-h-[60px]");

      const rowActions = within(row).getByTestId("account-row-actions");
      expect(row.lastElementChild).toBe(rowActions);
      expect(rowActions.className).toBe(expectedRowActionsClass);

      const actionColumn = within(rowActions).getByTestId(
        "account-action-column",
      );
      const disconnectSlot = within(rowActions).getByTestId(
        "account-disconnect-slot",
      );
      expect(rowActions.firstElementChild).toBe(actionColumn);
      expect(rowActions.lastElementChild).toBe(disconnectSlot);
      expect(actionColumn.className).toBe(expectedActionColumnClass);
      expect(actionColumn.className.split(" ")).toContain("w-40");
      expect(actionColumn.className.split(" ")).toContain("justify-end");
      expect(disconnectSlot.className).toBe(expectedDisconnectSlotClass);
      expect(
        within(disconnectSlot).queryByRole("button", {
          name: en.sidebar.log_out,
        }),
      ).not.toBeNull();
    }

    expect(googleRow().className).toBe(telegramRow().className);
    const googleAction = within(
      within(googleRow()).getByTestId("account-action-column"),
    );
    const telegramAction = within(
      within(telegramRow()).getByTestId("account-action-column"),
    );
    const googleLabel = googleAction.getByText(
      en.settings.account.active_library,
    );
    const useButton = telegramAction.getByRole("button", {
      name: en.settings.account.use_this_library,
    });
    expect(googleLabel).toBeTruthy();
    // The fixed-width action column and the Use this library button share
    // the same explicit width contract (button fills the w-40 column).
    const actionClass = within(googleRow())
      .getByTestId("account-action-column")
      .className.split(" ");
    expect(actionClass).toContain("w-40");
    expect(useButton.className.split(" ")).toContain("w-full");
  });

  it("renders Active library in the same centered action box as the Use this library button", () => {
    resetStore({
      googleConnected: true,
      googleProfile,
      telegramAvailable: true,
      telegramConnected: true,
      telegramProfile: testTelegramProfile,
      activeAccountId: "g@example.com",
    });
    renderSection();

    const activeLabel = within(googleRow()).getByText(
      en.settings.account.active_library,
    );
    const useButton = within(telegramRow()).getByRole("button", {
      name: en.settings.account.use_this_library,
    });
    const activeTokens = activeLabel.className.split(" ");
    const buttonTokens = useButton.className.split(" ");

    const sharedBoxTokens = [
      "w-full",
      "px-5",
      "py-2.5",
      "border",
      "border-transparent",
      "rounded-xl",
      "flex",
      "items-center",
      "justify-center",
      "text-sm",
      "font-medium",
      "whitespace-nowrap",
    ];
    for (const token of sharedBoxTokens) {
      expect(buttonTokens, `button missing ${token}`).toContain(token);
      expect(activeTokens, `active label missing ${token}`).toContain(token);
    }
    expect(activeTokens).not.toContain("font-semibold");
    expect(activeTokens).not.toContain("justify-end");
    expect(activeTokens.some((token) => token.startsWith("bg-"))).toBe(false);
    expect(activeTokens.some((token) => token.startsWith("shadow"))).toBe(
      false,
    );
  });

  it("keeps the same action and disconnect columns in place when switching the active library", () => {
    resetStore({
      googleConnected: true,
      googleProfile,
      telegramAvailable: true,
      telegramConnected: true,
      telegramProfile: testTelegramProfile,
      activeAccountId: "g@example.com",
    });
    const onSwitchActiveAccount = vi.fn((accountId: string) => {
      useAuthStore.setState({ activeAccountId: accountId });
      return true;
    });
    renderSection({ onSwitchActiveAccount });

    const snapshot = () =>
      [googleRow(), telegramRow()].map((row) => {
        const rowActions = within(row).getByTestId("account-row-actions");
        const actionColumn = within(rowActions).getByTestId(
          "account-action-column",
        );
        const disconnectSlot = within(rowActions).getByTestId(
          "account-disconnect-slot",
        );
        return {
          rowClass: row.className,
          rowActionsClass: rowActions.className,
          actionClass: actionColumn.className,
          disconnectClass: disconnectSlot.className,
          rowActionsChildren: Array.from(rowActions.children).map((child) =>
            child.getAttribute("data-testid"),
          ),
          rowLastChildIsRowActions: row.lastElementChild === rowActions,
          signOutInDisconnectSlot:
            within(disconnectSlot).queryByRole("button", {
              name: en.sidebar.log_out,
            }) !== null,
        };
      });

    const before = snapshot();
    fireEvent.click(
      within(telegramRow()).getByRole("button", {
        name: en.settings.account.use_this_library,
      }),
    );
    expect(onSwitchActiveAccount).toHaveBeenCalledWith("telegram:42");
    const after = snapshot();

    expect(after).toEqual(before);
    for (const entry of after) {
      expect(entry.rowActionsChildren).toEqual([
        "account-action-column",
        "account-disconnect-slot",
      ]);
      expect(entry.rowLastChildIsRowActions).toBe(true);
      expect(entry.signOutInDisconnectSlot).toBe(true);
    }
    expect(
      within(
        within(telegramRow()).getByTestId("account-action-column"),
      ).getByText(en.settings.account.active_library),
    ).toBeTruthy();
    expect(
      within(
        within(googleRow()).getByTestId("account-action-column"),
      ).getByRole("button", {
        name: en.settings.account.use_this_library,
      }),
    ).toBeTruthy();
  });

});
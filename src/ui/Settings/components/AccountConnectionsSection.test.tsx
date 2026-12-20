// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  render,
  screen,
  cleanup,
  fireEvent,
  waitFor,
  within,
} from "@testing-library/react";
import type { ComponentProps } from "react";
import { AccountConnectionsSection } from "./AccountConnectionsSection";
import { useAuthStore } from "../../../store/authStore";
import { telegramAccountId } from "../../../utils/accountIds";
import en from "../../../locales/en/translation.json";
import viLocale from "../../../locales/vi/translation.json";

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

type SectionProps = ComponentProps<typeof AccountConnectionsSection>;

const googleProfile = {
  name: "Google User",
  email: "g@example.com",
  picture: "",
};

function resetStore(
  overrides: Partial<{
    googleConnected: boolean;
    googleProfile: typeof googleProfile | null;
    telegramAvailable: boolean;
    telegramConnected: boolean;
    telegramProfile: typeof testTelegramProfile | null;
    activeAccountId: string | null;
  }> = {},
): void {
  useAuthStore.setState({
    isLoggedIn: false,
    isAuthHydrated: false,
    accessToken: null,
    userProfile: null,
    googleConnected: false,
    googleProfile: null,
    telegramAvailable: false,
    telegramConnected: false,
    telegramProfile: null,
    primaryProvider: null,
    activeAccountId: null,
    ...overrides,
  });
}

function renderSection(overrides: Partial<SectionProps> = {}) {
  const props: SectionProps = {
    onConnectGoogle: vi.fn(() => Promise.resolve({ access_token: "tok" })),
    onConnectTelegramSuccess: vi.fn(),
    onDisconnectGoogle: vi.fn(() => Promise.resolve()),
    onDisconnectTelegram: vi.fn(() => Promise.resolve()),
    onSwitchActiveAccount: vi.fn(() => true),
    ...overrides,
  };
  render(<AccountConnectionsSection {...props} />);
  return props;
}

function googleRow(): HTMLElement {
  return screen.getByTestId("account-row-google");
}

function telegramRow(): HTMLElement {
  return screen.getByTestId("account-row-telegram");
}

function expectNoStatusText(row: HTMLElement): void {
  expect(within(row).queryByText(/^(not )?connected$/i)).toBeNull();
}

function expectNotConnectedStatus(row: HTMLElement, title: string): void {
  const titleNode = within(row).getByText(title);
  const statusNode = within(row).getByText(
    en.settings.account.status_not_connected,
  );
  expect(statusNode.textContent).toBe("Not connected");
  expect(titleNode.parentElement).toBe(statusNode.parentElement);
  expect(within(row).queryByText(/^Connected$/)).toBeNull();
}

describe("AccountConnectionsSection", () => {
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

  it("renders Google connected with profile details and disconnects it without touching Telegram", async () => {
    resetStore({
      googleConnected: true,
      googleProfile,
      telegramAvailable: true,
      telegramConnected: true,
      telegramProfile: testTelegramProfile,
      activeAccountId: "g@example.com",
    });
    const props = renderSection();

    const row = googleRow();
    expect(within(row).getByText("Google User")).toBeTruthy();
    expect(within(row).getByText("g@example.com")).toBeTruthy();
    expectNoStatusText(row);
    expect(within(row).getByText("G")).toBeTruthy();

    fireEvent.click(
      within(row).getByRole("button", {
        name: en.sidebar.log_out,
      }),
    );

    await waitFor(() => {
      expect(props.onDisconnectGoogle).toHaveBeenCalledTimes(1);
    });
    expect(props.onDisconnectTelegram).not.toHaveBeenCalled();
    expect(useAuthStore.getState().telegramConnected).toBe(true);
  });

  it("offers connecting Google when signed in with Telegram only", async () => {
    resetStore({
      telegramAvailable: true,
      telegramConnected: true,
      telegramProfile: testTelegramProfile,
      activeAccountId: telegramAccountId(testTelegramProfile.id),
    });
    const props = renderSection();

    const row = googleRow();
    expectNotConnectedStatus(row, en.settings.account.google);
    expectNoStatusText(telegramRow());
    expect(
      within(telegramRow()).queryByRole("button", {
        name: en.settings.account.connect,
      }),
    ).toBeNull();
    expect(
      within(telegramRow()).getByRole("button", { name: en.sidebar.log_out }),
    ).toBeTruthy();

    fireEvent.click(
      within(row).getByRole("button", { name: en.settings.account.connect }),
    );

    await waitFor(() => {
      expect(props.onConnectGoogle).toHaveBeenCalledTimes(1);
    });
    expect(props.onDisconnectTelegram).not.toHaveBeenCalled();
    expect(useAuthStore.getState().telegramConnected).toBe(true);
  });

  it("shows Google not connected and connects successfully with a toast", async () => {
    const props = renderSection();

    const row = googleRow();
    expectNotConnectedStatus(row, en.settings.account.google);

    fireEvent.click(
      within(row).getByRole("button", { name: en.settings.account.connect }),
    );

    await waitFor(() => {
      expect(props.onConnectGoogle).toHaveBeenCalledTimes(1);
    });
    expect(toastMocks.showSuccessToast).toHaveBeenCalledWith(
      en.settings.account.google_connected,
    );
  });

  it("prevents double-submit while Google connect is pending", async () => {
    let settle: (value: unknown) => void = () => {};
    const onConnectGoogle = vi.fn(
      () =>
        new Promise((resolve) => {
          settle = resolve;
        }),
    );
    renderSection({ onConnectGoogle });

    const button = within(googleRow()).getByRole("button", {
      name: en.settings.account.connect,
    });
    fireEvent.click(button);
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(onConnectGoogle).toHaveBeenCalledTimes(1);

    settle({ access_token: "tok" });
    await waitFor(() => {
      expect(button).toBeEnabled();
    });
  });

  it.each([
    [
      "cancel",
      "User cancelled authorization",
      "info",
      en.login.cancelled,
      "login-cancelled",
    ],
    [
      "timeout",
      "Authorization timeout: user did not complete login",
      "error",
      en.login.timeout_error,
      "login-timeout",
    ],
    ["failed", new Error("boom"), "error", en.login.failed, "login-failed"],
  ] as const)(
    "classifies Google connect %s errors with localized toast and captureError",
    async (_label, error, toastKind, expectedToast, expectedKind) => {
      const onConnectGoogle = vi.fn((onError?: (err: unknown) => void) => {
        onError?.(error);
        return Promise.resolve(null);
      });
      renderSection({ onConnectGoogle });

      fireEvent.click(
        within(googleRow()).getByRole("button", {
          name: en.settings.account.connect,
        }),
      );

      await waitFor(() => {
        if (toastKind === "info") {
          expect(toastMocks.showInfoToast).toHaveBeenCalledWith(expectedToast);
        } else {
          expect(toastMocks.showErrorToast).toHaveBeenCalledWith(expectedToast);
        }
      });
      expect(captureErrorMock).toHaveBeenCalledWith(
        expect.objectContaining({ kind: expectedKind }),
      );
    },
  );

  it("catches unexpected Google connect rejection with a localized toast", async () => {
    const onConnectGoogle = vi.fn(() => Promise.reject(new Error("boom")));
    renderSection({ onConnectGoogle });

    fireEvent.click(
      within(googleRow()).getByRole("button", {
        name: en.settings.account.connect,
      }),
    );

    await waitFor(() => {
      expect(toastMocks.showErrorToast).toHaveBeenCalledWith(en.login.failed);
    });
    expect(captureErrorMock).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "login-failed" }),
    );
  });

  it("catches unexpected Google disconnect rejection with a localized toast", async () => {
    resetStore({ googleConnected: true, googleProfile });
    const onDisconnectGoogle = vi.fn(() =>
      Promise.reject(new Error("backend down")),
    );
    renderSection({ onDisconnectGoogle });

    fireEvent.click(
      within(googleRow()).getByRole("button", {
        name: en.sidebar.log_out,
      }),
    );

    await waitFor(() => {
      expect(toastMocks.showErrorToast).toHaveBeenCalledWith(
        en.settings.account.disconnect_google_failed,
      );
    });
    expect(captureErrorMock).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "disconnect-google-failed" }),
    );
  });

  it("offers connecting Telegram when signed in with Google only", () => {
    resetStore({ googleConnected: true, googleProfile });
    const props = renderSection();

    expect(screen.queryByTestId("telegram-login-dialog")).toBeNull();
    const row = telegramRow();
    expectNotConnectedStatus(row, en.settings.account.telegram);
    expectNoStatusText(googleRow());
    expect(
      within(googleRow()).queryByRole("button", {
        name: en.settings.account.connect,
      }),
    ).toBeNull();
    expect(
      within(googleRow()).getByRole("button", { name: en.sidebar.log_out }),
    ).toBeTruthy();

    fireEvent.click(
      within(row).getByRole("button", { name: en.settings.account.connect }),
    );
    expect(screen.getByTestId("telegram-login-dialog")).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", { name: "mock-connect-telegram" }),
    );
    expect(props.onConnectTelegramSuccess).toHaveBeenCalledWith(
      testTelegramProfile,
    );
    expect(props.onDisconnectGoogle).not.toHaveBeenCalled();
    expect(useAuthStore.getState().googleConnected).toBe(true);
  });

  it("renders connected Telegram profile with initial fallback and disconnects without touching Google", async () => {
    resetStore({
      googleConnected: true,
      googleProfile,
      telegramAvailable: true,
      telegramConnected: true,
      telegramProfile: testTelegramProfile,
      activeAccountId: "g@example.com",
    });
    const props = renderSection();

    const row = telegramRow();
    expect(within(row).getByText("An Nguyen")).toBeTruthy();
    expect(within(row).getByText("@an")).toBeTruthy();
    expect(within(row).getByText("A")).toBeTruthy();
    expect(row.querySelector("img")).toBeNull();

    fireEvent.click(
      within(row).getByRole("button", {
        name: en.sidebar.log_out,
      }),
    );

    await waitFor(() => {
      expect(props.onDisconnectTelegram).toHaveBeenCalledTimes(1);
    });
    expect(props.onDisconnectGoogle).not.toHaveBeenCalled();
    expect(useAuthStore.getState().googleConnected).toBe(true);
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

  it("falls back to the initial letter when the Telegram avatar fails to load", () => {
    resetStore({
      telegramAvailable: true,
      telegramConnected: true,
      telegramProfile: {
        ...testTelegramProfile,
        avatarDataUrl: "data:image/png;base64,broken",
      },
    });
    renderSection();

    const row = telegramRow();
    const image = within(row).getByAltText(en.common.profile_alt);
    expect(within(row).queryByText("A")).toBeNull();

    fireEvent.error(image);

    expect(within(row).queryByAltText(en.common.profile_alt)).toBeNull();
    expect(within(row).getByText("A")).toBeTruthy();
  });

  it("connects Telegram through the dialog and reports success", () => {
    resetStore({ telegramAvailable: true });
    const props = renderSection();

    fireEvent.click(
      within(telegramRow()).getByRole("button", {
        name: en.settings.account.connect,
      }),
    );
    expect(screen.getByTestId("telegram-login-dialog")).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", { name: "mock-connect-telegram" }),
    );

    expect(props.onConnectTelegramSuccess).toHaveBeenCalledWith(
      testTelegramProfile,
    );
    expect(toastMocks.showSuccessToast).toHaveBeenCalledWith(
      en.settings.account.telegram_connected,
    );
    expect(screen.queryByTestId("telegram-login-dialog")).toBeNull();
  });

  it("catches unexpected Telegram disconnect rejection with a localized toast", async () => {
    resetStore({
      telegramAvailable: true,
      telegramConnected: true,
      telegramProfile: testTelegramProfile,
    });
    const onDisconnectTelegram = vi.fn(() =>
      Promise.reject(new Error("backend down")),
    );
    renderSection({ onDisconnectTelegram });

    fireEvent.click(
      within(telegramRow()).getByRole("button", {
        name: en.sidebar.log_out,
      }),
    );

    await waitFor(() => {
      expect(toastMocks.showErrorToast).toHaveBeenCalledWith(
        en.settings.account.disconnect_telegram_failed,
      );
    });
    expect(captureErrorMock).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "disconnect-telegram-failed" }),
    );
  });

  it("shows active badge for Telegram and switches to Google when both are connected", () => {
    resetStore({
      googleConnected: true,
      googleProfile,
      telegramAvailable: true,
      telegramConnected: true,
      telegramProfile: testTelegramProfile,
      activeAccountId: telegramAccountId(testTelegramProfile.id),
    });
    const props = renderSection();

    expect(
      within(telegramRow()).getByText(en.settings.account.active_library),
    ).toBeTruthy();
    expect(
      within(telegramRow()).queryByRole("button", {
        name: en.settings.account.use_this_library,
      }),
    ).toBeNull();
    expect(
      within(googleRow()).queryByText(en.settings.account.active_library),
    ).toBeNull();

    fireEvent.click(
      within(googleRow()).getByRole("button", {
        name: en.settings.account.use_this_library,
      }),
    );
    expect(props.onSwitchActiveAccount).toHaveBeenCalledWith("g@example.com");
  });

  it("shows active badge for Google and switches to Telegram when both are connected", () => {
    resetStore({
      googleConnected: true,
      googleProfile,
      telegramAvailable: true,
      telegramConnected: true,
      telegramProfile: testTelegramProfile,
      activeAccountId: "g@example.com",
    });
    const props = renderSection();

    expect(
      within(googleRow()).getByText(en.settings.account.active_library),
    ).toBeTruthy();
    expect(
      within(telegramRow()).queryByText(en.settings.account.active_library),
    ).toBeNull();

    fireEvent.click(
      within(telegramRow()).getByRole("button", {
        name: en.settings.account.use_this_library,
      }),
    );
    expect(props.onSwitchActiveAccount).toHaveBeenCalledWith("telegram:42");
  });

  it("hides the Google switch until the Google account email is known", () => {
    resetStore({
      googleConnected: true,
      googleProfile: null,
      telegramAvailable: true,
      telegramConnected: true,
      telegramProfile: testTelegramProfile,
      activeAccountId: "telegram:42",
    });
    renderSection();

    expect(
      within(googleRow()).queryByRole("button", {
        name: en.settings.account.use_this_library,
      }),
    ).toBeNull();
    expectNoStatusText(googleRow());
    expect(
      within(telegramRow()).getByText(en.settings.account.active_library),
    ).toBeTruthy();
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

  it("reports a failed active-library switch", () => {
    resetStore({
      googleConnected: true,
      googleProfile,
      telegramAvailable: true,
      telegramConnected: true,
      telegramProfile: testTelegramProfile,
      activeAccountId: "g@example.com",
    });
    const onSwitchActiveAccount = vi.fn(() => false);
    renderSection({ onSwitchActiveAccount });

    fireEvent.click(
      within(telegramRow()).getByRole("button", {
        name: en.settings.account.use_this_library,
      }),
    );

    expect(toastMocks.showErrorToast).toHaveBeenCalledWith(
      en.settings.account.switch_account_failed,
    );
    expect(captureErrorMock).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "switch-account-failed" }),
    );
  });

  it("shows Not connected only under signed-out rows and keeps profile details and actions", () => {
    expect(en.settings.account.status_not_connected).toBe("Not connected");
    expect(viLocale.settings.account.status_not_connected).toBe("Chưa kết nối");
    expect("status_connected" in en.settings.account).toBe(false);
    expect("status_connected" in viLocale.settings.account).toBe(false);

    renderSection();

    expectNotConnectedStatus(googleRow(), en.settings.account.google);
    expectNotConnectedStatus(telegramRow(), en.settings.account.telegram);
    for (const row of [googleRow(), telegramRow()]) {
      expect(
        within(row).getByRole("button", { name: en.settings.account.connect }),
      ).toBeTruthy();
    }

    cleanup();
    resetStore({
      googleConnected: true,
      googleProfile,
      telegramAvailable: true,
      telegramConnected: true,
      telegramProfile: testTelegramProfile,
      activeAccountId: "g@example.com",
    });
    renderSection();

    expect(within(googleRow()).getByText("Google User")).toBeTruthy();
    expect(within(googleRow()).getByText("g@example.com")).toBeTruthy();
    expect(within(googleRow()).getByText("G")).toBeTruthy();
    expect(within(telegramRow()).getByText("An Nguyen")).toBeTruthy();
    expect(within(telegramRow()).getByText("@an")).toBeTruthy();
    expect(within(telegramRow()).getByText("A")).toBeTruthy();
    for (const row of [googleRow(), telegramRow()]) {
      expectNoStatusText(row);
      expect(
        within(row).getByRole("button", { name: en.sidebar.log_out }),
      ).toBeTruthy();
    }
    expect(
      within(googleRow()).getByText(en.settings.account.active_library),
    ).toBeTruthy();
    expect(
      within(telegramRow()).getByRole("button", {
        name: en.settings.account.use_this_library,
      }),
    ).toBeTruthy();
  });

  it("shows service app icons for signed-out avatars and keeps signed-in avatars unchanged", () => {
    renderSection();

    expect(within(googleRow()).queryByText("G")).toBeNull();
    expect(within(telegramRow()).queryByText("T")).toBeNull();

    const googleSignedOutIcon = googleRow().querySelector(
      '[data-source="google"]',
    );
    expect(googleSignedOutIcon).not.toBeNull();
    expect(
      within(googleRow()).getByRole("img", { name: en.common.profile_alt }),
    ).toBe(googleSignedOutIcon);

    const telegramSignedOutIcon = telegramRow().querySelector(
      '[data-source="telegram"]',
    );
    expect(telegramSignedOutIcon).not.toBeNull();
    expect(
      within(telegramRow()).getByRole("img", { name: en.common.profile_alt }),
    ).toBe(telegramSignedOutIcon);

    cleanup();
    resetStore({
      googleConnected: true,
      googleProfile: {
        ...googleProfile,
        picture: "https://example.com/avatar.png",
      },
      telegramAvailable: true,
      telegramConnected: true,
      telegramProfile: {
        ...testTelegramProfile,
        avatarDataUrl: "data:image/png;base64,avatar",
      },
      activeAccountId: "g@example.com",
    });
    renderSection();

    const googlePhoto = within(googleRow()).getByAltText(en.common.profile_alt);
    expect(googlePhoto.tagName).toBe("IMG");
    expect(googlePhoto.getAttribute("src")).toBe(
      "https://example.com/avatar.png",
    );
    expect(googleRow().querySelector("[data-source]")).toBeNull();

    const telegramPhoto = within(telegramRow()).getByAltText(
      en.common.profile_alt,
    );
    expect(telegramPhoto.tagName).toBe("IMG");
    expect(telegramPhoto.getAttribute("src")).toBe(
      "data:image/png;base64,avatar",
    );
    expect(telegramRow().querySelector("[data-source]")).toBeNull();
  });
});

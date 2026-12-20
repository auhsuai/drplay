// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within, cleanup } from "@testing-library/react";
import { describe, expect, it, vi, afterEach, beforeEach } from "vitest";
import { useAuthStore } from "../../../store/authStore";
import en from "../../../locales/en/translation.json";
import { googleProfile, resetStore, renderSection, googleRow, telegramRow, expectNoStatusText, expectNotConnectedStatus } from "./testUtils";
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

describe("AccountConnectionsSection ? telegramAuth", () => {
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

});
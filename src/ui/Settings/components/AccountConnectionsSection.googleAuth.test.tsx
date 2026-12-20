// @vitest-environment jsdom
import { fireEvent, waitFor, within, cleanup } from "@testing-library/react";
import { describe, expect, it, vi, afterEach, beforeEach } from "vitest";
import { useAuthStore } from "../../../store/authStore";
import { telegramAccountId } from "../../../utils/accountIds";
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

describe("AccountConnectionsSection ? googleAuth", () => {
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

});
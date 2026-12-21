// @vitest-environment jsdom
import { fireEvent, within, cleanup } from "@testing-library/react";
import { describe, expect, it, vi, afterEach, beforeEach } from "vitest";
import { telegramAccountId } from "../../../utils/accountIds";
import en from "../../../locales/en/translation.json";
import { googleProfile, resetStore, renderSection, googleRow, telegramRow, expectNoStatusText } from "./testUtils";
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

describe("AccountConnectionsSection ? activeLibrary", () => {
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

});
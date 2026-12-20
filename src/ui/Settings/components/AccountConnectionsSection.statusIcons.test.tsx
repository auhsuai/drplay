// @vitest-environment jsdom
import { cleanup, within } from "@testing-library/react";
import { describe, expect, it, vi, afterEach, beforeEach } from "vitest";
import en from "../../../locales/en/translation.json";
import viLocale from "../../../locales/vi/translation.json";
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

describe("AccountConnectionsSection ? statusIcons", () => {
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
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { cancelTelegramLogin, checkTelegramPassword, requestTelegramCode, resendTelegramCode, signInTelegram, TelegramCommandError } from "../../../utils/telegram";
import en from "../../../locales/en/translation.json";
import { meta, renderDialog, submitPhone } from "./testUtils";

vi.mock("../../../utils/telegram", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../utils/telegram")>();
  return {
    ...actual,
    requestTelegramCode: vi.fn(),
    resendTelegramCode: vi.fn(),
    signInTelegram: vi.fn(),
    checkTelegramPassword: vi.fn(),
    cancelTelegramLogin: vi.fn(),
  };
});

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
      t: (key: string, options?: unknown) => {
        const raw = resolveKey(key) ?? key;
        if (options && typeof options === "object") {
          return raw.replace(/\{\{(\w+)\}\}/g, (_, name: string) => {
            const value = (options as Record<string, unknown>)[name];
            return typeof value === "string" || typeof value === "number"
              ? String(value)
              : "";
          });
        }
        return raw;
      },
    }),
  };
});

const requestCodeMock = vi.mocked(requestTelegramCode);
const resendCodeMock = vi.mocked(resendTelegramCode);
const signInMock = vi.mocked(signInTelegram);
const checkPasswordMock = vi.mocked(checkTelegramPassword);
const cancelMock = vi.mocked(cancelTelegramLogin);

describe("TelegramLoginDialog ? phoneEntry", () => {
  beforeEach(() => {
    requestCodeMock.mockReset();
    resendCodeMock.mockReset();
    signInMock.mockReset();
    checkPasswordMock.mockReset();
    cancelMock.mockReset();
    cancelMock.mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("defaults country code to +84 and disables send until a phone is entered", async () => {
    requestCodeMock.mockResolvedValueOnce(meta());
    renderDialog();

    const country = screen.getByLabelText("Country code");
    const send = screen.getByRole("button", { name: "Send code" });
    expect(country).toHaveValue("+84");
    expect(send).toBeDisabled();

    fireEvent.change(screen.getByLabelText("Phone number"), {
      target: { value: "912345678" },
    });
    expect(send).toBeEnabled();

    fireEvent.click(send);

    await waitFor(() => {
      expect(requestCodeMock).toHaveBeenCalledWith("+84912345678");
    });
    expect(
      screen.getByText("We sent a login code by SMS."),
    ).toBeInTheDocument();
    expect(screen.getByText("Enter the 5-digit code.")).toBeInTheDocument();
  });

  it.each([
    ["app", null, "We sent a login code to your Telegram app."],
    ["sms", null, "We sent a login code by SMS."],
    ["call", null, "Telegram will call you with the login code."],
    ["email", "a***@gmail.com", "We sent a login code to a***@gmail.com."],
    ["email", null, "We sent a login code to your email."],
    ["unknown", null, "Open your Telegram app to find the login code."],
  ] as const)(
    "shows the channel message for codeType=%s (pattern=%s)",
    async (codeType, emailPattern, expected) => {
      requestCodeMock.mockResolvedValueOnce(meta({ codeType, emailPattern }));
      renderDialog();
      await submitPhone();
      expect(screen.getByText(expected)).toBeInTheDocument();
    },
  );

  it("shows invalid_phone under the phone field", async () => {
    requestCodeMock.mockRejectedValueOnce(
      new TelegramCommandError("invalid_phone", {}),
    );
    renderDialog();

    fireEvent.change(screen.getByLabelText("Phone number"), {
      target: { value: "123" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send code" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "Enter a valid phone number with country code.",
    );
    expect(screen.getByLabelText("Phone number")).toBeInTheDocument();
  });
});

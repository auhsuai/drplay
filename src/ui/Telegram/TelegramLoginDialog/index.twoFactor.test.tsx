// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { cancelTelegramLogin, checkTelegramPassword, requestTelegramCode, resendTelegramCode, signInTelegram, TelegramCommandError } from "../../../utils/telegram";
import en from "../../../locales/en/translation.json";
import { profile, meta, renderDialog, submitPhone } from "./testUtils";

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

describe("TelegramLoginDialog ? twoFactor", () => {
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

  it("shows the 2FA hint and completes the password step", async () => {
    requestCodeMock.mockResolvedValueOnce(meta());
    signInMock.mockResolvedValueOnce({
      status: "password_required",
      hint: "pet name",
    });
    checkPasswordMock.mockResolvedValueOnce({ status: "connected", profile });
    const { onConnected } = renderDialog();
    await submitPhone();

    fireEvent.change(screen.getByLabelText("Login code"), {
      target: { value: "12345" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Verify" }));

    await waitFor(() => {
      expect(screen.getByText("Two-factor authentication")).toBeInTheDocument();
    });
    expect(screen.getByText("Hint")).toBeInTheDocument();
    expect(screen.getByText("pet name")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Password"), {
      target: { value: "secret" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Verify" }));

    await waitFor(() => {
      expect(onConnected).toHaveBeenCalledWith(profile);
    });
    expect(checkPasswordMock).toHaveBeenCalledWith("flow-1", "secret");
  });

  it("clears the password and updates the hint on password_invalid", async () => {
    requestCodeMock.mockResolvedValueOnce(meta());
    signInMock.mockResolvedValueOnce({
      status: "password_required",
      hint: "pet",
    });
    checkPasswordMock.mockRejectedValueOnce(
      new TelegramCommandError("password_invalid", { hint: "first pet" }),
    );
    renderDialog();
    await submitPhone();

    fireEvent.change(screen.getByLabelText("Login code"), {
      target: { value: "12345" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Verify" }));
    const passwordInput = await screen.findByLabelText("Password");

    fireEvent.change(passwordInput, { target: { value: "wrong" } });
    fireEvent.click(screen.getByRole("button", { name: "Verify" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("That password is incorrect. Try again.");
    expect(passwordInput).toHaveValue("");
    expect(screen.getByText("first pet")).toBeInTheDocument();
  });
});

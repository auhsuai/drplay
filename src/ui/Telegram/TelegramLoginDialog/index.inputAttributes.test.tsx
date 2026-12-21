// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { cancelTelegramLogin, checkTelegramPassword, requestTelegramCode, resendTelegramCode, signInTelegram } from "../../../utils/telegram";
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

describe("TelegramLoginDialog ? inputAttributes", () => {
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

  it("disables spellcheck on phone, code, and password text inputs", async () => {
    requestCodeMock.mockResolvedValueOnce(meta());
    signInMock.mockResolvedValueOnce({
      status: "password_required",
      hint: null,
    });
    renderDialog();
    expect(
      screen.getByLabelText("Country code").getAttribute("spellcheck"),
    ).toBe("false");
    expect(
      screen.getByLabelText("Phone number").getAttribute("spellcheck"),
    ).toBe("false");

    await submitPhone();
    expect(screen.getByLabelText("Login code").getAttribute("spellcheck")).toBe(
      "false",
    );

    fireEvent.change(screen.getByLabelText("Login code"), {
      target: { value: "12345" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Verify" }));
    await waitFor(() => {
      expect(screen.getByLabelText("Password")).toBeInTheDocument();
    });
    expect(screen.getByLabelText("Password").getAttribute("spellcheck")).toBe(
      "false",
    );
  });

  it("disables autofill suggestions on the country code and phone inputs", () => {
    renderDialog();
    const country = screen.getByLabelText("Country code");
    const phone = screen.getByLabelText("Phone number");
    const form = phone.closest("form");
    expect(form).toHaveAttribute("autocomplete", "off");
    for (const input of [country, phone]) {
      expect(input).toHaveAttribute("autocomplete", "off");
      expect(input).toHaveAttribute("autocorrect", "off");
      expect(input).toHaveAttribute("autocapitalize", "off");
      expect(input).toHaveAttribute("spellcheck", "false");
      expect(input.getAttribute("autocomplete")).not.toMatch(
        /^(tel-country-code|tel-national)$/,
      );
    }
  });

  it("disables autofill and OTP hints on the login code input", async () => {
    requestCodeMock.mockResolvedValueOnce(meta());
    renderDialog();
    await submitPhone();

    const codeInput = screen.getByLabelText("Login code");
    expect(codeInput).toHaveAttribute("inputmode", "numeric");
    expect(codeInput).toHaveAttribute("autocomplete", "off");
    expect(codeInput).toHaveAttribute("autocorrect", "off");
    expect(codeInput).toHaveAttribute("autocapitalize", "off");
    expect(codeInput).toHaveAttribute("spellcheck", "false");
    expect(codeInput).not.toHaveAttribute("autocomplete", "one-time-code");
    expect(codeInput.closest("form")).toHaveAttribute("autocomplete", "off");
  });

  it("keeps current-password autocomplete on 2FA and no phone or code hints", async () => {
    requestCodeMock.mockResolvedValueOnce(meta());
    signInMock.mockResolvedValueOnce({
      status: "password_required",
      hint: null,
    });
    renderDialog();
    await submitPhone();

    fireEvent.change(screen.getByLabelText("Login code"), {
      target: { value: "12345" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Verify" }));
    const passwordInput = await screen.findByLabelText("Password");
    expect(passwordInput).toHaveAttribute("type", "password");
    expect(passwordInput).toHaveAttribute("autocomplete", "current-password");
    expect(passwordInput.closest("form")).not.toHaveAttribute(
      "autocomplete",
      "on",
    );
    for (const input of screen.getByRole("dialog").querySelectorAll("input")) {
      expect(input.getAttribute("autocomplete")).not.toMatch(
        /^(tel-country-code|tel-national|one-time-code)$/,
      );
    }
  });
});

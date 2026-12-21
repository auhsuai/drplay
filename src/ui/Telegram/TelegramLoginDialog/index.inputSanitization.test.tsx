// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { cancelTelegramLogin, checkTelegramPassword, requestTelegramCode, resendTelegramCode, signInTelegram } from "../../../utils/telegram";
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

describe("TelegramLoginDialog ? inputSanitization", () => {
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

  it("sanitizes phone input to digits only and submits the same formatted phone", async () => {
    requestCodeMock.mockResolvedValueOnce(meta());
    renderDialog();

    const phoneInput = screen.getByLabelText("Phone number");
    fireEvent.change(phoneInput, { target: { value: " 0912-345-678 " } });
    expect(phoneInput).toHaveValue("0912345678");

    fireEvent.change(phoneInput, { target: { value: " +84 912-abc " } });
    expect(phoneInput).toHaveValue("84912");

    fireEvent.change(phoneInput, {
      target: { value: "+84 (912) abc 345 678" },
    });
    expect(phoneInput).toHaveValue("84912345678");

    fireEvent.change(phoneInput, { target: { value: " 0912-345-678 " } });
    fireEvent.click(screen.getByRole("button", { name: "Send code" }));

    await waitFor(() => {
      expect(requestCodeMock).toHaveBeenCalledWith("+84912345678");
    });
  });

  it("sanitizes country code to an optional leading plus and digits", () => {
    renderDialog();
    const country = screen.getByLabelText("Country code");

    fireEvent.change(country, { target: { value: " + 8 4 " } });
    expect(country).toHaveValue("+84");

    fireEvent.change(country, { target: { value: "++8+4" } });
    expect(country).toHaveValue("+84");

    fireEvent.change(country, { target: { value: "-8 4 x" } });
    expect(country).toHaveValue("84");
  });

  it("submits sanitized country code and phone together", async () => {
    requestCodeMock.mockResolvedValueOnce(meta());
    renderDialog();

    fireEvent.change(screen.getByLabelText("Country code"), {
      target: { value: " + 8 4 " },
    });
    fireEvent.change(screen.getByLabelText("Phone number"), {
      target: { value: " 0912-345-678 " },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send code" }));

    await waitFor(() => {
      expect(requestCodeMock).toHaveBeenCalledWith("+84912345678");
    });
  });

  it("keeps invalid_phone validation when the leading plus is removed", async () => {
    renderDialog();

    fireEvent.change(screen.getByLabelText("Country code"), {
      target: { value: "84" },
    });
    fireEvent.change(screen.getByLabelText("Phone number"), {
      target: { value: "912345678" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send code" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "Enter a valid phone number with country code.",
    );
    expect(requestCodeMock).not.toHaveBeenCalled();
  });

  it("sanitizes login code on typing and paste, keeping only digits up to codeLength", async () => {
    requestCodeMock.mockResolvedValueOnce(meta({ codeLength: 5 }));
    signInMock.mockResolvedValueOnce({ status: "connected", profile });
    renderDialog();
    await submitPhone();

    const codeInput = screen.getByLabelText("Login code");
    fireEvent.change(codeInput, { target: { value: "1a2 b-3" } });
    expect(codeInput).toHaveValue("123");

    fireEvent.change(codeInput, { target: { value: " 12a-3 45 " } });
    expect(codeInput).toHaveValue("12345");

    fireEvent.change(codeInput, { target: { value: "12 34 567" } });
    expect(codeInput).toHaveValue("12345");

    fireEvent.click(screen.getByRole("button", { name: "Verify" }));
    await waitFor(() => {
      expect(signInMock).toHaveBeenCalledWith("flow-1", "12345");
    });
  });

  it("truncates pasted login code to a shorter codeLength", async () => {
    requestCodeMock.mockResolvedValueOnce(meta({ codeLength: 4 }));
    renderDialog();
    await submitPhone();

    const codeInput = screen.getByLabelText("Login code");
    fireEvent.change(codeInput, { target: { value: " 12 345 " } });
    expect(codeInput).toHaveValue("1234");
  });

  it("keeps all pasted digits when codeLength is null", async () => {
    requestCodeMock.mockResolvedValueOnce(meta({ codeLength: null }));
    renderDialog();
    await submitPhone();

    const codeInput = screen.getByLabelText("Login code");
    fireEvent.change(codeInput, { target: { value: " 12 345 678 " } });
    expect(codeInput).toHaveValue("12345678");
  });

  it("does not trim or sanitize the 2FA password", async () => {
    requestCodeMock.mockResolvedValueOnce(meta());
    signInMock.mockResolvedValueOnce({
      status: "password_required",
      hint: null,
    });
    checkPasswordMock.mockResolvedValueOnce({ status: "connected", profile });
    renderDialog();
    await submitPhone();

    fireEvent.change(screen.getByLabelText("Login code"), {
      target: { value: "12345" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Verify" }));
    const passwordInput = await screen.findByLabelText("Password");

    fireEvent.change(passwordInput, { target: { value: " pass word " } });
    expect(passwordInput).toHaveValue(" pass word ");
    fireEvent.click(screen.getByRole("button", { name: "Verify" }));

    await waitFor(() => {
      expect(checkPasswordMock).toHaveBeenCalledWith("flow-1", " pass word ");
    });
  });
});

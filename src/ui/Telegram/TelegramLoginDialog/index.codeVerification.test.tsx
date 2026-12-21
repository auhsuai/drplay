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

describe("TelegramLoginDialog ? codeVerification", () => {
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

  it("verifies the code, closes, and reports the connected profile without cancelling", async () => {
    requestCodeMock.mockResolvedValueOnce(meta());
    signInMock.mockResolvedValueOnce({ status: "connected", profile });
    const { onClose, onConnected } = renderDialog();
    await submitPhone();

    fireEvent.change(screen.getByLabelText("Login code"), {
      target: { value: "12345" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Verify" }));

    await waitFor(() => {
      expect(onConnected).toHaveBeenCalledWith(profile);
    });
    expect(signInMock).toHaveBeenCalledWith("flow-1", "12345");
    expect(onClose).toHaveBeenCalled();
    expect(cancelMock).not.toHaveBeenCalled();
  });

  it("keeps the code and shows invalid_code error", async () => {
    requestCodeMock.mockResolvedValueOnce(meta());
    signInMock.mockRejectedValueOnce(
      new TelegramCommandError("invalid_code", {}),
    );
    renderDialog();
    await submitPhone();

    const codeInput = screen.getByLabelText("Login code");
    fireEvent.change(codeInput, { target: { value: "11111" } });
    fireEvent.click(screen.getByRole("button", { name: "Verify" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "That code is incorrect. Check it and try again.",
    );
    expect(codeInput).toHaveValue("11111");
  });
});

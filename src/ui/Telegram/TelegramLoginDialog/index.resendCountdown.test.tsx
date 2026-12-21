// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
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

describe("TelegramLoginDialog ? resendCountdown", () => {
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

  it("enables resend immediately on code_expired and counts down resend from timeoutSecs", async () => {
    vi.useFakeTimers();
    requestCodeMock.mockResolvedValueOnce(meta({ timeoutSecs: 30 }));
    renderDialog();

    fireEvent.change(screen.getByLabelText("Phone number"), {
      target: { value: "912345678" },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send code" }));
      await Promise.resolve();
    });

    expect(
      screen.getByRole("button", { name: "Resend code in 30s" }),
    ).toBeDisabled();

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(
      screen.getByRole("button", { name: "Resend code in 29s" }),
    ).toBeDisabled();

    for (let i = 0; i < 29; i += 1) {
      act(() => {
        vi.advanceTimersByTime(1000);
      });
    }
    const resend = screen.getByRole("button", { name: "Resend code" });
    expect(resend).toBeEnabled();

    resendCodeMock.mockResolvedValueOnce(
      meta({ codeType: "call", timeoutSecs: 15 }),
    );
    fireEvent.change(screen.getByLabelText("Login code"), {
      target: { value: "99999" },
    });
    await act(async () => {
      fireEvent.click(resend);
      await Promise.resolve();
    });

    expect(resendCodeMock).toHaveBeenCalledWith("flow-1");
    expect(requestCodeMock).toHaveBeenCalledTimes(1);
    expect(
      screen.getByText("Telegram will call you with the login code."),
    ).toBeInTheDocument();
    expect(screen.getByLabelText("Login code")).toHaveValue("");
    expect(
      screen.getByRole("button", { name: "Resend code in 15s" }),
    ).toBeDisabled();
  });

  it("code_expired clears the resend countdown", async () => {
    vi.useFakeTimers();
    requestCodeMock.mockResolvedValueOnce(meta({ timeoutSecs: 60 }));
    signInMock.mockRejectedValueOnce(
      new TelegramCommandError("code_expired", {}),
    );
    renderDialog();

    fireEvent.change(screen.getByLabelText("Phone number"), {
      target: { value: "912345678" },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send code" }));
      await Promise.resolve();
    });
    expect(
      screen.getByRole("button", { name: "Resend code in 60s" }),
    ).toBeDisabled();

    fireEvent.change(screen.getByLabelText("Login code"), {
      target: { value: "12345" },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Verify" }));
      await Promise.resolve();
    });

    expect(
      screen.getByText("This code has expired. Request a new one."),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Resend code" })).toBeEnabled();
  });

  it("flood_wait shows a live countdown and disables actions until it ends", async () => {
    vi.useFakeTimers();
    requestCodeMock.mockResolvedValueOnce(meta({ timeoutSecs: 0 }));
    signInMock.mockRejectedValueOnce(
      new TelegramCommandError("flood_wait", { retryAfterSecs: 3 }),
    );
    renderDialog();

    fireEvent.change(screen.getByLabelText("Phone number"), {
      target: { value: "912345678" },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send code" }));
      await Promise.resolve();
    });
    fireEvent.change(screen.getByLabelText("Login code"), {
      target: { value: "12345" },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Verify" }));
      await Promise.resolve();
    });

    expect(
      screen.getByText("Too many attempts. Try again in 3s."),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Verify" })).toBeDisabled();

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(
      screen.getByText("Too many attempts. Try again in 2s."),
    ).toBeInTheDocument();

    for (let i = 0; i < 2; i += 1) {
      act(() => {
        vi.advanceTimersByTime(1000);
      });
    }
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: "Verify" })).toBeEnabled();
  });

  it("restart_required on resend returns to the phone step with an error", async () => {
    requestCodeMock.mockResolvedValueOnce(meta({ timeoutSecs: 0 }));
    resendCodeMock.mockRejectedValueOnce(
      new TelegramCommandError("restart_required", {}),
    );
    renderDialog();
    await submitPhone();

    fireEvent.click(screen.getByRole("button", { name: "Resend code" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "The sign-in session expired. Enter your phone number again.",
    );
    expect(screen.getByLabelText("Phone number")).toBeInTheDocument();
  });
});

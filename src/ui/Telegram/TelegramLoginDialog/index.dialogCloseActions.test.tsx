// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen } from "@testing-library/react";
import { cancelTelegramLogin, checkTelegramPassword, requestTelegramCode, resendTelegramCode, signInTelegram, TelegramCommandError } from "../../../utils/telegram";
import en from "../../../locales/en/translation.json";
import { meta, renderDialog } from "./testUtils";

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

describe("TelegramLoginDialog ? dialogCloseActions", () => {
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


  async function renderAtStep(step: "phone" | "code" | "password") {
    requestCodeMock.mockResolvedValueOnce(meta({ timeoutSecs: 0 }));
    if (step !== "phone") {
      signInMock.mockResolvedValueOnce({
        status: "password_required",
        hint: null,
      });
    }
    const { onClose } = renderDialog();
    if (step === "phone") return { onClose };
    fireEvent.change(screen.getByLabelText("Phone number"), {
      target: { value: "912345678" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send code" }));
    await screen.findByLabelText("Login code");
    if (step === "code") return { onClose };
    fireEvent.change(screen.getByLabelText("Login code"), {
      target: { value: "12345" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Verify" }));
    await screen.findByLabelText("Password");
    return { onClose };
  }

  it.each(["phone", "code", "password"] as const)(
    "X button closes the dialog on the %s step",
    async (step) => {
      const { onClose } = await renderAtStep(step);
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      expect(onClose).toHaveBeenCalledTimes(1);
      if (step === "phone") {
        expect(cancelMock).not.toHaveBeenCalled();
      } else {
        expect(cancelMock).toHaveBeenCalledWith("flow-1");
      }
    },
  );

  it.each(["phone", "code", "password"] as const)(
    "Cancel closes the dialog on the %s step",
    async (step) => {
      const { onClose } = await renderAtStep(step);
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(onClose).toHaveBeenCalledTimes(1);
      if (step === "phone") {
        expect(cancelMock).not.toHaveBeenCalled();
      } else {
        expect(cancelMock).toHaveBeenCalledWith("flow-1");
      }
    },
  );

  it("shows a clear message on network errors", async () => {
    requestCodeMock.mockRejectedValueOnce(
      new TelegramCommandError("network", {}),
    );
    renderDialog();

    fireEvent.change(screen.getByLabelText("Phone number"), {
      target: { value: "912345678" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send code" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "Couldn't reach Telegram. Check your connection and try again.",
    );
  });
});

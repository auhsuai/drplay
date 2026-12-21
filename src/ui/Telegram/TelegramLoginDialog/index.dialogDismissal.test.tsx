// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen } from "@testing-library/react";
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

describe("TelegramLoginDialog ? dialogDismissal", () => {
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

  it("closing with an active flow cancels the backend login best-effort", async () => {
    requestCodeMock.mockResolvedValueOnce(meta({ timeoutSecs: 0 }));
    cancelMock.mockRejectedValueOnce(new Error("cancel failed"));
    const { onClose } = renderDialog();
    await submitPhone();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(cancelMock).toHaveBeenCalledWith("flow-1");
    expect(onClose).toHaveBeenCalled();
  });

  it("backdrop click does not close or reset the dialog on any step", async () => {
    requestCodeMock.mockResolvedValueOnce(meta({ timeoutSecs: 0 }));
    signInMock.mockResolvedValueOnce({
      status: "password_required",
      hint: null,
    });
    const { onClose } = renderDialog();
    const backdrop = () => {
      const dialog = screen.getByRole("dialog");
      return dialog.parentElement as HTMLElement;
    };

    fireEvent.change(screen.getByLabelText("Phone number"), {
      target: { value: "912345678" },
    });
    fireEvent.click(backdrop());
    fireEvent.click(screen.getByRole("dialog"));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Phone number")).toHaveValue("912345678");

    fireEvent.click(screen.getByRole("button", { name: "Send code" }));
    await screen.findByLabelText("Login code");
    fireEvent.change(screen.getByLabelText("Login code"), {
      target: { value: "12345" },
    });
    fireEvent.click(backdrop());
    expect(onClose).not.toHaveBeenCalled();
    expect(cancelMock).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Login code")).toHaveValue("12345");

    fireEvent.click(screen.getByRole("button", { name: "Verify" }));
    await screen.findByLabelText("Password");
    fireEvent.change(screen.getByLabelText("Password"), {
      target: { value: "sec ret" },
    });
    fireEvent.click(backdrop());
    expect(onClose).not.toHaveBeenCalled();
    expect(cancelMock).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Password")).toHaveValue("sec ret");
  });

  it("Escape does not close or cancel the dialog on any step", async () => {
    requestCodeMock.mockResolvedValueOnce(meta({ timeoutSecs: 0 }));
    signInMock.mockResolvedValueOnce({
      status: "password_required",
      hint: null,
    });
    const { onClose } = renderDialog();

    fireEvent.change(screen.getByLabelText("Phone number"), {
      target: { value: "912345678" },
    });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Phone number")).toHaveValue("912345678");

    fireEvent.click(screen.getByRole("button", { name: "Send code" }));
    await screen.findByLabelText("Login code");
    fireEvent.change(screen.getByLabelText("Login code"), {
      target: { value: "12345" },
    });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    expect(cancelMock).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Login code")).toHaveValue("12345");

    fireEvent.click(screen.getByRole("button", { name: "Verify" }));
    await screen.findByLabelText("Password");
    fireEvent.change(screen.getByLabelText("Password"), {
      target: { value: "secret" },
    });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    expect(cancelMock).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Password")).toHaveValue("secret");
  });
});

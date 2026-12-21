// @vitest-environment jsdom
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { cleanup, fireEvent, screen } from "@testing-library/react";
import { cancelTelegramLogin, checkTelegramPassword, requestTelegramCode, resendTelegramCode, signInTelegram } from "../../../utils/telegram";
import en from "../../../locales/en/translation.json";
import { meta, renderDialog, submitPhone, captureCreateFolderDialogClasses, expectMatchCreateFolderDialog } from "./testUtils";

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

describe("TelegramLoginDialog ? dialogShell", () => {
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

  it("matches the Create-a-folder dialog shell on the phone step", () => {
    const ref = captureCreateFolderDialogClasses();
    renderDialog();
    expectMatchCreateFolderDialog(ref, "Send code");
  });

  it("matches the Create-a-folder dialog shell on the code step", async () => {
    const ref = captureCreateFolderDialogClasses();
    requestCodeMock.mockResolvedValueOnce(meta());
    renderDialog();
    await submitPhone();
    expectMatchCreateFolderDialog(ref, "Verify");
  });

  it("matches the Create-a-folder dialog shell on the 2FA password step", async () => {
    const ref = captureCreateFolderDialogClasses();
    requestCodeMock.mockResolvedValueOnce(meta());
    signInMock.mockResolvedValueOnce({
      status: "password_required",
      hint: "pet name",
    });
    renderDialog();
    await submitPhone();

    fireEvent.change(screen.getByLabelText("Login code"), {
      target: { value: "12345" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Verify" }));
    await screen.findByLabelText("Password");
    expectMatchCreateFolderDialog(ref, "Verify");
  });
});

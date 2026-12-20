// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  render,
  screen,
  cleanup,
  fireEvent,
  waitFor,
  act,
  within,
} from "@testing-library/react";
import { TelegramLoginDialog } from "./index";
import { NewFolderModal } from "../../MainContent/components/NewFolderModal";
import {
  cancelTelegramLogin,
  checkTelegramPassword,
  requestTelegramCode,
  resendTelegramCode,
  signInTelegram,
  TelegramCommandError,
  type TelegramCodeRequestResult,
  type TelegramProfile,
} from "../../../utils/telegram";
import en from "../../../locales/en/translation.json";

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

const profile: TelegramProfile = {
  id: 42,
  firstName: "An",
  lastName: null,
  fullName: "An",
  username: "an",
  avatarDataUrl: null,
};

function meta(
  overrides: Partial<TelegramCodeRequestResult> = {},
): TelegramCodeRequestResult {
  return {
    flowId: "flow-1",
    codeType: "sms",
    codeLength: 5,
    timeoutSecs: 0,
    nextCodeType: null,
    emailPattern: null,
    ...overrides,
  };
}

function renderDialog() {
  const onClose = vi.fn();
  const onConnected = vi.fn();
  render(
    <TelegramLoginDialog open onClose={onClose} onConnected={onConnected} />,
  );
  return { onClose, onConnected };
}

async function submitPhone(phone = "912345678") {
  fireEvent.change(screen.getByLabelText("Phone number"), {
    target: { value: phone },
  });
  fireEvent.click(screen.getByRole("button", { name: "Send code" }));
  await waitFor(() => {
    expect(screen.getByLabelText("Login code")).toBeInTheDocument();
  });
}

interface DialogShellClasses {
  overlay: string;
  panel: string;
  input: string;
  primary: string;
  cancel: string;
}

function captureCreateFolderDialogClasses(): DialogShellClasses {
  render(
    <NewFolderModal
      isOpen
      onClose={vi.fn()}
      onCreate={vi.fn()}
      isCreating={false}
    />,
  );
  const panel = screen.getByRole("dialog");
  const dialog = within(panel);
  const classes: DialogShellClasses = {
    overlay: panel.parentElement?.className ?? "",
    panel: panel.className,
    input: panel.querySelector("input")?.className ?? "",
    cancel: dialog.getByRole("button", { name: "Cancel" }).className,
    primary: dialog.getByRole("button", { name: "Create" }).className,
  };
  cleanup();
  return classes;
}

function expectMatchCreateFolderDialog(
  ref: DialogShellClasses,
  primaryName: string,
) {
  const panel = screen.getByRole("dialog");
  expect(panel.className).toBe(ref.panel);
  expect(panel.parentElement?.className).toBe(ref.overlay);
  const dialog = within(panel);
  const cancel = dialog.getByRole("button", { name: "Cancel" });
  expect(cancel.className).toBe(ref.cancel);
  const primary = dialog.getByRole("button", { name: primaryName });
  expect(primary.className).toBe(ref.primary);
  expect(primary.className).not.toContain("w-full");
  const inputs = Array.from(panel.querySelectorAll("input"));
  expect(inputs.length).toBeGreaterThan(0);
  for (const input of inputs) {
    if (
      input.parentElement?.querySelector(
        '[data-testid="telegram-country-flag"]',
      )
    ) {
      // Country-code input reserves right padding for the embedded flag.
      expect(input.className).toBe(`${ref.input} pr-11`);
    } else {
      expect(input.className).toBe(ref.input);
    }
  }
}

describe("TelegramLoginDialog", () => {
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

  it("shows the Vietnam flag inside the country-code input for the default +84", () => {
    renderDialog();
    const country = screen.getByLabelText("Country code");
    const flag = screen.getByTestId("telegram-country-flag");
    expect(flag).toHaveAttribute("data-country", "VN");
    expect(flag).toHaveAttribute("aria-hidden", "true");
    expect(flag.className).toContain("w-5");
    expect(flag.className).toContain("h-[15px]");
    expect(flag.className).toContain("right-4");
    expect(flag.className).toContain("top-1/2");
    expect(flag.className).toContain("-translate-y-1/2");
    expect(country.className).toContain("pr-11");
    expect(country.className).toContain("px-4");
    expect(country.parentElement).toContainElement(flag);
    expect(country.parentElement?.className).toContain("relative");
    const phone = screen.getByLabelText("Phone number");
    expect(phone.parentElement).not.toContainElement(flag);
    const flagImage = screen.getByTestId("telegram-country-flag-image");
    expect(flagImage.className).toContain("fi-vn");
    expect(flagImage.className).toContain("block");
    expect(flagImage.className).toContain("h-full");
    expect(flagImage.className).toContain("w-full");
    expect(flagImage.className).toContain("rounded-[2px]");
    expect(flagImage.className).toContain("bg-contain");
    expect(flagImage.className).toContain("bg-center");
    expect(flagImage.className).toContain("bg-no-repeat");
    for (const element of [flag, flagImage]) {
      const classes = element.className.split(/\s+/);
      expect(
        classes.some(
          (name) =>
            /^(border|outline|ring|shadow)(-|$)/.test(name) ||
            /^(dark:)?(border|ring|shadow)/.test(name),
        ),
      ).toBe(false);
    }
    expect(flag.querySelector("img")).toBeNull();
    expect(flag.querySelector("svg")).toBeNull();
    expect(screen.queryByTestId("telegram-country-flag-fallback")).toBeNull();
  });

  it("swaps the flag live as the country code changes", () => {
    renderDialog();
    const country = screen.getByLabelText("Country code");
    const flag = screen.getByTestId("telegram-country-flag");

    fireEvent.change(country, { target: { value: "+81" } });
    expect(flag).toHaveAttribute("data-country", "JP");

    fireEvent.change(country, { target: { value: "+1" } });
    expect(flag).toHaveAttribute("data-country", "US");

    fireEvent.change(country, { target: { value: "+1242" } });
    expect(flag).toHaveAttribute("data-country", "BS");

    fireEvent.change(country, { target: { value: "+44" } });
    expect(flag).toHaveAttribute("data-country", "GB");

    fireEvent.change(country, { target: { value: "+61" } });
    expect(flag).toHaveAttribute("data-country", "AU");

    fireEvent.change(country, { target: { value: " + 8 4 " } });
    expect(flag).toHaveAttribute("data-country", "VN");
  });

  it("shows the neutral globe fallback for unknown or incomplete codes without changing the flag slot", () => {
    renderDialog();
    const country = screen.getByLabelText("Country code");
    const flag = screen.getByTestId("telegram-country-flag");
    const slotClass = flag.className;
    const countryClass = country.className;
    expect(flag.className).toContain("w-5");
    expect(flag.className).toContain("h-[15px]");
    expect(flag.className).toContain("right-4");
    expect(country.parentElement).toContainElement(flag);

    fireEvent.change(country, { target: { value: "+8" } });
    expect(flag).not.toHaveAttribute("data-country");
    expect(
      screen.getByTestId("telegram-country-flag-fallback"),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("telegram-country-flag-image")).toBeNull();
    expect(flag.className).toBe(slotClass);
    expect(country.className).toBe(countryClass);
    expect(flag.querySelector("svg")).not.toBeNull();

    fireEvent.change(country, { target: { value: "+999" } });
    expect(flag).not.toHaveAttribute("data-country");
    expect(
      screen.getByTestId("telegram-country-flag-fallback"),
    ).toBeInTheDocument();
    expect(flag.className).toBe(slotClass);

    fireEvent.change(country, { target: { value: "+" } });
    expect(flag).not.toHaveAttribute("data-country");
    expect(
      screen.getByTestId("telegram-country-flag-fallback"),
    ).toBeInTheDocument();
    expect(flag.className).toBe(slotClass);

    fireEvent.change(country, { target: { value: "+84" } });
    expect(flag).toHaveAttribute("data-country", "VN");
    expect(flag.className).toBe(slotClass);
    expect(country.className).toBe(countryClass);
    expect(screen.queryByTestId("telegram-country-flag-fallback")).toBeNull();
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

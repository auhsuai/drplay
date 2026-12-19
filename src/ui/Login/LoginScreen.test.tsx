// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  render,
  screen,
  cleanup,
  fireEvent,
  waitFor,
  act,
} from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import { captureError } from "../../utils/errorLog";
import { LoginScreen } from "./LoginScreen";
import en from "../../locales/en/translation.json";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

vi.mock("react-i18next", () => {
  // Resolve keys against the real en resources so assertions read the
  // shipped copy instead of hard-coded fallbacks.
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
      t: (key: string, fallback?: string) => resolveKey(key) ?? fallback ?? key,
    }),
  };
});

vi.mock("../../utils/errorLog", () => ({
  captureError: vi.fn().mockResolvedValue(undefined),
}));

const invokeMock = vi.mocked(invoke);
const captureErrorMock = vi.mocked(captureError);

function renderLogin() {
  const onLogin = vi.fn();
  render(<LoginScreen onLogin={onLogin} />);
  return { onLogin };
}

function toastRootText(): string {
  // simpleToast mounts to document.body (stacking-context fix, see
  // simpleToast.tsx) — query body-level, not #content-area.
  return document.querySelector(".app-toast")?.textContent ?? "";
}

describe("LoginScreen invoke login error handling", () => {
  beforeEach(() => {
    document.body.innerHTML = '<div id="content-area"></div>';
    invokeMock.mockReset();
    captureErrorMock.mockClear();
  });

  afterEach(() => {
    cleanup();
  });

  it("shows cancel toast and logs login-cancelled when user cancels authorization", async () => {
    invokeMock.mockRejectedValueOnce("User cancelled authorization");
    renderLogin();

    fireEvent.click(screen.getByRole("button"));

    await waitFor(() => {
      expect(toastRootText()).toContain("Sign-in cancelled.");
    });
    expect(captureErrorMock).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "LoginScreen",
        kind: "login-cancelled",
      }),
    );
  });

  it("shows timeout toast on authorization timeout", async () => {
    invokeMock.mockRejectedValueOnce(
      "Authorization timeout: user did not complete login within 5 minutes.",
    );
    renderLogin();

    fireEvent.click(screen.getByRole("button"));

    await waitFor(() => {
      expect(toastRootText()).toContain("Sign-in timed out. Please try again.");
    });
  });

  it("shows failed toast and logs login-failed on unexpected error", async () => {
    invokeMock.mockRejectedValueOnce(new Error("boom"));
    renderLogin();

    fireEvent.click(screen.getByRole("button"));

    await waitFor(() => {
      expect(toastRootText()).toContain("Couldn't sign in. Please try again.");
    });
    expect(captureErrorMock).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "error",
        source: "LoginScreen",
        kind: "login-failed",
      }),
    );
  });

  it("forwards both access_token and refresh_token to onLogin on successful invoke", async () => {
    invokeMock.mockResolvedValueOnce({
      access_token: "token-123",
      refresh_token: "refresh-456",
    });
    const { onLogin } = renderLogin();

    fireEvent.click(screen.getByRole("button"));

    await waitFor(() => {
      expect(onLogin).toHaveBeenCalledWith({
        access_token: "token-123",
        refresh_token: "refresh-456",
      });
    });
    expect(toastRootText()).toBe("");
    expect(captureErrorMock).not.toHaveBeenCalled();
  });

  it("forwards access_token to onLogin when refresh_token is absent", async () => {
    invokeMock.mockResolvedValueOnce({ access_token: "token-123" });
    const { onLogin } = renderLogin();

    fireEvent.click(screen.getByRole("button"));

    await waitFor(() => {
      expect(onLogin).toHaveBeenCalledWith({ access_token: "token-123" });
    });
    expect(toastRootText()).toBe("");
    expect(captureErrorMock).not.toHaveBeenCalled();
  });

  it("forwards expires_in from the Rust login payload to onLogin (type contract for B1)", async () => {
    invokeMock.mockResolvedValueOnce({
      access_token: "token-123",
      refresh_token: "refresh-456",
      expires_in: 3599,
    });
    const { onLogin } = renderLogin();

    fireEvent.click(screen.getByRole("button"));

    await waitFor(() => {
      expect(onLogin).toHaveBeenCalledWith({
        access_token: "token-123",
        refresh_token: "refresh-456",
        expires_in: 3599,
      });
    });
    expect(toastRootText()).toBe("");
    expect(captureErrorMock).not.toHaveBeenCalled();
  });

  it("renders the cancel action as a real <button> (keyboard accessible)", () => {
    const CANCEL_DELAY_MS = 5000;
    vi.useFakeTimers();
    try {
      invokeMock.mockImplementation(() => new Promise(() => {}));
      renderLogin();
      fireEvent.click(screen.getByRole("button"));
      act(() => {
        vi.advanceTimersByTime(CANCEL_DELAY_MS);
      });
      const cancelAction = screen.getByRole("button", { name: "Cancel" });
      expect(cancelAction.tagName).toBe("BUTTON");
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancel button still triggers the cancel flow (toast shown)", () => {
    const CANCEL_DELAY_MS = 5000;
    vi.useFakeTimers();
    try {
      invokeMock.mockImplementation(() => new Promise(() => {}));
      renderLogin();
      fireEvent.click(screen.getByRole("button"));
      act(() => {
        vi.advanceTimersByTime(CANCEL_DELAY_MS);
      });
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(toastRootText()).toContain("Connection cancelled.");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("LoginScreen cancel invalidates the in-flight attempt (P2-13a-5)", () => {
  beforeEach(() => {
    document.body.innerHTML = '<div id="content-area"></div>';
    invokeMock.mockReset();
    captureErrorMock.mockClear();
  });

  afterEach(() => {
    cleanup();
  });

  it("cancel rồi invoke cũ resolve muộn → KHÔNG ghost login (onLogin không được gọi)", async () => {
    vi.useFakeTimers();
    try {
      let resolveInvoke: (value: unknown) => void = () => {};
      invokeMock.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveInvoke = resolve;
          }),
      );
      const { onLogin } = renderLogin();
      const connectButton = screen.getByRole("button");
      fireEvent.click(connectButton);

      act(() => {
        vi.advanceTimersByTime(5000);
      });
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(toastRootText()).toContain("Connection cancelled.");

      await act(async () => {
        resolveInvoke({ access_token: "stale-token" });
        await Promise.resolve();
      });

      expect(onLogin).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("attempt cũ resolve muộn sau khi user thử lại → onLogin chỉ nhận token mới nhất, đúng 1 lần", async () => {
    vi.useFakeTimers();
    try {
      let resolveFirst: (value: unknown) => void = () => {};
      let resolveSecond: (value: unknown) => void = () => {};
      invokeMock
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveFirst = resolve;
            }),
        )
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveSecond = resolve;
            }),
        );
      const { onLogin } = renderLogin();
      const connectButton = screen.getByRole("button");
      fireEvent.click(connectButton);

      act(() => {
        vi.advanceTimersByTime(5000);
      });
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      fireEvent.click(connectButton);

      await act(async () => {
        resolveFirst({ access_token: "stale-token" });
        await Promise.resolve();
      });
      expect(onLogin).not.toHaveBeenCalled();

      await act(async () => {
        resolveSecond({ access_token: "fresh-token" });
        await Promise.resolve();
      });
      expect(onLogin).toHaveBeenCalledTimes(1);
      expect(onLogin).toHaveBeenCalledWith({ access_token: "fresh-token" });
    } finally {
      vi.useRealTimers();
    }
  });
});

const telegramProfile = {
  id: 42,
  firstName: "An",
  lastName: null,
  fullName: "An",
  username: "an",
  avatarDataUrl: null,
};

function setTauriRuntime(enabled: boolean) {
  if (enabled) {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  } else {
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  }
}

describe("LoginScreen Telegram link", () => {
  beforeEach(() => {
    document.body.innerHTML = '<div id="content-area"></div>';
    invokeMock.mockReset();
    captureErrorMock.mockClear();
  });

  afterEach(() => {
    setTauriRuntime(false);
    cleanup();
  });

  it("does not probe Telegram outside the Tauri runtime and keeps the single Google button", async () => {
    renderLogin();
    await act(async () => {
      await Promise.resolve();
    });

    expect(invokeMock).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("button", { name: "or sign in with Telegram" }),
    ).toBeNull();
    expect(screen.getAllByRole("button")).toHaveLength(1);
  });

  it("hides the Telegram link when Telegram is unavailable", async () => {
    setTauriRuntime(true);
    invokeMock.mockResolvedValue({
      available: false,
      connected: false,
      profile: null,
    });
    renderLogin();

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("telegram_status");
    });
    expect(
      screen.queryByRole("button", { name: "or sign in with Telegram" }),
    ).toBeNull();
    expect(screen.getAllByRole("button")).toHaveLength(1);
  });

  it("hides the Telegram link when the status invoke rejects", async () => {
    setTauriRuntime(true);
    invokeMock.mockRejectedValue({ code: "not_configured" });
    renderLogin();

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("telegram_status");
    });
    expect(
      screen.queryByRole("button", { name: "or sign in with Telegram" }),
    ).toBeNull();
  });

  it("shows a white underlined link with brand-primary hover and opens the dialog", async () => {
    setTauriRuntime(true);
    invokeMock.mockResolvedValue({
      available: true,
      connected: false,
      profile: null,
    });
    renderLogin();

    const link = await screen.findByRole("button", {
      name: "or sign in with Telegram",
    });
    expect(link.className).toContain("text-white");
    expect(link.className).toContain("underline");
    expect(link.className).toContain("hover:text-brand-primary");

    fireEvent.click(link);

    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getByText("Sign in with Telegram")).toBeInTheDocument();
  });

  it("completes Telegram login and forwards the profile to onTelegramLogin", async () => {
    setTauriRuntime(true);
    invokeMock.mockImplementation((command: string) => {
      if (command === "telegram_status") {
        return Promise.resolve({
          available: true,
          connected: false,
          profile: null,
        });
      }
      if (command === "telegram_request_code") {
        return Promise.resolve({
          flowId: "flow-1",
          codeType: "sms",
          codeLength: 5,
          timeoutSecs: 0,
          nextCodeType: null,
          emailPattern: null,
        });
      }
      if (command === "telegram_sign_in") {
        return Promise.resolve({
          status: "connected",
          profile: telegramProfile,
        });
      }
      return Promise.reject(new Error(`unexpected command ${command}`));
    });
    const onLogin = vi.fn();
    const onTelegramLogin = vi.fn();
    render(<LoginScreen onLogin={onLogin} onTelegramLogin={onTelegramLogin} />);

    const link = await screen.findByRole("button", {
      name: "or sign in with Telegram",
    });
    fireEvent.click(link);
    fireEvent.change(screen.getByLabelText("Phone number"), {
      target: { value: "912345678" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send code" }));
    const codeInput = await screen.findByLabelText("Login code");
    fireEvent.change(codeInput, { target: { value: "12345" } });
    fireEvent.click(screen.getByRole("button", { name: "Verify" }));

    await waitFor(() => {
      expect(onTelegramLogin).toHaveBeenCalledWith(telegramProfile);
    });
    expect(onLogin).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

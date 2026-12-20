// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  TELEGRAM_PREMIUM_LIMIT_NOTICE_EVENT,
  useTelegramPremiumNotice,
} from "./useTelegramPremiumNotice";

type Handler = (event: { event: string; id: number; payload: unknown }) => void;

const eventMocks = vi.hoisted(() => {
  const handlers = new Set<Handler>();
  return {
    handlers,
    listen: vi.fn(),
    unlisten: vi.fn(() => {
      for (const handler of eventMocks.handlers)
        eventMocks.handlers.delete(handler);
    }),
  };
});

const toastMocks = vi.hoisted(() => ({ showInfoToast: vi.fn() }));
const i18nMocks = vi.hoisted(() => ({
  t: vi.fn(
    (key: string, options?: Record<string, unknown>) =>
      `${key}:${String(options?.seconds)}:${String(options?.period)}`,
  ),
}));
const errorMocks = vi.hoisted(() => ({ captureError: vi.fn() }));

vi.mock("@tauri-apps/api/event", () => ({ listen: eventMocks.listen }));
vi.mock("../utils/simpleToast", () => ({
  showInfoToast: toastMocks.showInfoToast,
}));
vi.mock("../i18n", () => ({ default: { t: i18nMocks.t } }));
vi.mock("../utils/errorLog", () => ({
  captureError: errorMocks.captureError,
}));

function deliver(payload: unknown): void {
  for (const handler of [...eventMocks.handlers]) {
    handler({ event: TELEGRAM_PREMIUM_LIMIT_NOTICE_EVENT, id: 1, payload });
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  eventMocks.handlers.clear();
  eventMocks.listen.mockImplementation((_name: string, handler: Handler) => {
    eventMocks.handlers.add(handler);
    return Promise.resolve(() => {
      eventMocks.handlers.delete(handler);
      eventMocks.unlisten();
    });
  });
});

describe("useTelegramPremiumNotice", () => {
  it("subscribes to the backend event and shows one info notice for a valid payload", async () => {
    renderHook(() => {
      useTelegramPremiumNotice();
    });
    await waitFor(() => {
      expect(eventMocks.listen).toHaveBeenCalledWith(
        "telegram_premium_limit_notice",
        expect.any(Function),
      );
    });
    expect(eventMocks.handlers.size).toBe(1);

    act(() => {
      deliver({ retryAfterSecs: 60, periodSecs: 3600 });
    });

    expect(toastMocks.showInfoToast).toHaveBeenCalledTimes(1);
    expect(toastMocks.showInfoToast).toHaveBeenCalledWith(
      "telegram.premium_limit_notice:60:3600",
      { duration: 6000 },
    );
  });

  it("ignores malformed payloads and logs a context-free warning", async () => {
    renderHook(() => {
      useTelegramPremiumNotice();
    });
    await waitFor(() => {
      expect(eventMocks.handlers.size).toBe(1);
    });

    act(() => {
      deliver({ retryAfterSecs: "nope", periodSecs: 3600 });
    });

    expect(toastMocks.showInfoToast).not.toHaveBeenCalled();
    expect(errorMocks.captureError).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        message: expect.stringContaining(
          "telegram-premium-notice-invalid-payload",
        ) as unknown as string,
      }),
    );
  });

  it("unsubscribes on unmount and stops showing notices", async () => {
    const { unmount } = renderHook(() => {
      useTelegramPremiumNotice();
    });
    await waitFor(() => {
      expect(eventMocks.handlers.size).toBe(1);
    });

    unmount();

    expect(eventMocks.unlisten).toHaveBeenCalledTimes(1);
    expect(eventMocks.handlers.size).toBe(0);

    act(() => {
      deliver({ retryAfterSecs: 60, periodSecs: 3600 });
    });
    expect(toastMocks.showInfoToast).not.toHaveBeenCalled();
  });

  it("unlistens a listener that resolves after unmount", async () => {
    let resolveListen!: (stop: () => void) => void;
    eventMocks.listen.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveListen = resolve;
        }),
    );
    const lateUnlisten = vi.fn();
    const { unmount } = renderHook(() => {
      useTelegramPremiumNotice();
    });
    unmount();

    act(() => {
      resolveListen(lateUnlisten);
    });
    await waitFor(() => {
      expect(lateUnlisten).toHaveBeenCalledTimes(1);
    });
  });

  it("logs listen failures without throwing or leaving an unhandled rejection", async () => {
    eventMocks.listen.mockRejectedValueOnce(new Error("ipc unavailable"));
    renderHook(() => {
      useTelegramPremiumNotice();
    });

    await waitFor(() => {
      expect(errorMocks.captureError).toHaveBeenCalledWith(
        expect.objectContaining({
          level: "warn",
          message: expect.stringContaining(
            "listen-failed",
          ) as unknown as string,
        }),
      );
    });
    expect(toastMocks.showInfoToast).not.toHaveBeenCalled();
  });
});

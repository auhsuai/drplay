// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import type { TelegramRootScanState } from "../../../hooks/useTelegramRootScan";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { TelegramScanStatus } from "./TelegramScanStatus";

function makeScan(
  overrides: Partial<TelegramRootScanState> = {},
): TelegramRootScanState {
  return {
    isTelegramRoot: true,
    peerId: "-1009",
    topicId: null,
    phase: "scanning",
    indexedCount: 3,
    mode: "initial",
    waitSeconds: undefined,
    errorCode: undefined,
    retry: vi.fn(),
    ...overrides,
  };
}

describe("TelegramScanStatus up-to-date auto-hide", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("hides the up-to-date status after 4000ms", () => {
    render(<TelegramScanStatus scan={makeScan({ phase: "done" })} />);
    expect(screen.getByTestId("telegram-scan-status").textContent).toContain(
      "telegram_root.up_to_date",
    );

    act(() => {
      vi.advanceTimersByTime(3999);
    });
    expect(screen.queryByTestId("telegram-scan-status")).not.toBeNull();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.queryByTestId("telegram-scan-status")).toBeNull();
  });

  it.each(["scanning", "waiting", "paused", "error"] as const)(
    "keeps %s visible beyond 4000ms",
    (phase) => {
      render(<TelegramScanStatus scan={makeScan({ phase, waitSeconds: 5 })} />);
      act(() => {
        vi.advanceTimersByTime(10000);
      });
      expect(screen.queryByTestId("telegram-scan-status")).not.toBeNull();
    },
  );

  it("keeps the error retry control visible after 4000ms", () => {
    const retry = vi.fn();
    render(
      <TelegramScanStatus
        scan={makeScan({ phase: "error", errorCode: "network", retry })}
      />,
    );
    act(() => {
      vi.advanceTimersByTime(10000);
    });
    expect(screen.getByRole("button", { name: "common.retry" })).toBeTruthy();
  });

  it("shows again and resets the 4s timer when new indexing starts", () => {
    const { rerender } = render(
      <TelegramScanStatus
        scan={makeScan({ phase: "done", indexedCount: 3 })}
      />,
    );
    act(() => {
      vi.advanceTimersByTime(4000);
    });
    expect(screen.queryByTestId("telegram-scan-status")).toBeNull();

    // New indexing starts: visible immediately and stays visible while scanning.
    rerender(
      <TelegramScanStatus
        scan={makeScan({
          phase: "scanning",
          indexedCount: 3,
          mode: "incremental",
        })}
      />,
    );
    expect(screen.queryByTestId("telegram-scan-status")).not.toBeNull();
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(screen.queryByTestId("telegram-scan-status")).not.toBeNull();

    // Completing again starts a fresh 4s window.
    rerender(
      <TelegramScanStatus
        scan={makeScan({ phase: "done", indexedCount: 4, mode: "incremental" })}
      />,
    );
    expect(screen.queryByTestId("telegram-scan-status")).not.toBeNull();
    act(() => {
      vi.advanceTimersByTime(3500);
    });
    expect(screen.queryByTestId("telegram-scan-status")).not.toBeNull();
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(screen.queryByTestId("telegram-scan-status")).toBeNull();
  });

  it("resets the timer when a new done progress arrives", () => {
    const { rerender } = render(
      <TelegramScanStatus
        scan={makeScan({ phase: "done", indexedCount: 3 })}
      />,
    );
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    rerender(
      <TelegramScanStatus
        scan={makeScan({ phase: "done", indexedCount: 5 })}
      />,
    );
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(screen.queryByTestId("telegram-scan-status")).not.toBeNull();
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.queryByTestId("telegram-scan-status")).toBeNull();
  });
});

// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { TelegramRootScanState } from "../../../hooks/useTelegramRootScan";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      typeof options?.indexed === "number"
        ? `${key}:${String(options.indexed)}`
        : key,
  }),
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

describe("TelegramScanStatus", () => {
  afterEach(() => {
    cleanup();
  });

  it.each(["scanning", "waiting", "paused"] as const)(
    "stays silent for %s when the list already has rows",
    (phase) => {
      render(
        <TelegramScanStatus
          scan={makeScan({ phase, waitSeconds: 5 })}
          hasRows
        />,
      );
      expect(screen.queryByTestId("telegram-scan-status")).toBeNull();
    },
  );

  it("shows scanning with the indexed count while the list is empty", () => {
    render(
      <TelegramScanStatus
        scan={makeScan({ phase: "scanning", indexedCount: 3 })}
        hasRows={false}
      />,
    );
    expect(screen.getByTestId("telegram-scan-status").textContent).toContain(
      "telegram_root.scanning:3",
    );
    expect(
      screen.getByTestId("telegram-scan-status").getAttribute("role"),
    ).toBe("status");
  });

  it.each(["waiting", "paused"] as const)(
    "shows %s while the list is empty",
    (phase) => {
      render(
        <TelegramScanStatus
          scan={makeScan({ phase, waitSeconds: 5 })}
          hasRows={false}
        />,
      );
      expect(screen.getByTestId("telegram-scan-status").textContent).toContain(
        `telegram_root.${phase}`,
      );
    },
  );

  it.each([true, false])(
    "never shows the up-to-date status (hasRows=%s)",
    (hasRows) => {
      render(
        <TelegramScanStatus
          scan={makeScan({ phase: "done" })}
          hasRows={hasRows}
        />,
      );
      expect(screen.queryByTestId("telegram-scan-status")).toBeNull();
    },
  );

  it.each([true, false])(
    "keeps error and retry visible (hasRows=%s)",
    (hasRows) => {
      const retry = vi.fn();
      render(
        <TelegramScanStatus
          scan={makeScan({ phase: "error", errorCode: "network", retry })}
          hasRows={hasRows}
        />,
      );
      expect(screen.getByTestId("telegram-scan-status").textContent).toContain(
        "telegram_root.error",
      );
      // Scan errors are announced by MainContent's shared live region; the
      // visible error row does not double-announce via role=status.
      expect(
        screen.getByTestId("telegram-scan-status").getAttribute("role"),
      ).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "common.retry" }));
      expect(retry).toHaveBeenCalledTimes(1);
    },
  );

  it("hides scanning once rows arrive and keeps done hidden", () => {
    const { rerender } = render(
      <TelegramScanStatus
        scan={makeScan({ phase: "scanning", indexedCount: 3 })}
        hasRows={false}
      />,
    );
    expect(screen.queryByTestId("telegram-scan-status")).not.toBeNull();

    rerender(
      <TelegramScanStatus
        scan={makeScan({ phase: "scanning", indexedCount: 5 })}
        hasRows
      />,
    );
    expect(screen.queryByTestId("telegram-scan-status")).toBeNull();

    rerender(
      <TelegramScanStatus
        scan={makeScan({ phase: "done", indexedCount: 5 })}
        hasRows={false}
      />,
    );
    expect(screen.queryByTestId("telegram-scan-status")).toBeNull();
  });

  it.each([
    { isTelegramRoot: false },
    { peerId: null },
    { phase: null },
  ] as Partial<TelegramRootScanState>[])(
    "renders nothing outside a Telegram root with a scan phase (%o)",
    (override) => {
      render(<TelegramScanStatus scan={makeScan(override)} hasRows={false} />);
      expect(screen.queryByTestId("telegram-scan-status")).toBeNull();
    },
  );
});

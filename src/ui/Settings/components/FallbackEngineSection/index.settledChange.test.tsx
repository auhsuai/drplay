// @vitest-environment jsdom
import { FallbackEngineSection } from "./index";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../../../../locales/en/translation.json";
import { STATUS_COMMAND, INSTALL_COMMAND, CHANGED_EVENT, notInstalled, installed } from "./testUtils";
// react-i18next has no initialized instance in the node test env (i18n.ts
// touches localStorage at import time), so stub useTranslation to resolve
// against the real en resources (same block as SettingsTab.test.tsx:21-52).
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
      // i18next's t(key, options) shape: the second argument carries the
      // interpolation vars ({{version}}). A string second arg is the
      // defaultValue fallback.
      t: (key: string, options?: Record<string, string | number> | string) => {
        const resolved =
          resolveKey(key) ?? (typeof options === "string" ? options : key);
        if (typeof options === "object") {
          return resolved.replace(/\{\{(\w+)\}\}/g, (_, name: string) =>
            String(options[name] ?? `{{${name}}}`),
          );
        }
        return resolved;
      },
    }),
    // The real SettingsTab (mounted by the integration tests in this file) now
    // includes SyncSection, which reaches `utils/sync/syncSettings` and therefore
    // the real i18n instance that calls `i18n.use(initReactI18next)`.
    initReactI18next: { type: "3rdParty", init: () => {} },
  };
});

const invokeMock = vi.hoisted(() => vi.fn());
// `isTauri` is part of the same module and the real i18n instance (pulled in by
// the Settings group) asks it before touching the Tauri bridge. jsdom is not a
// Tauri webview, so the honest answer is "no" rather than a load-time crash.
vi.mock("@tauri-apps/api/core", () => ({
  invoke: invokeMock,
  isTauri: () => false,
}));

// Event listeners: `listen` hands back an UnlistenFn and the test pushes
// payloads through the captured handler, exactly like the real event bus. Two
// channels exist now (progress + settled-changed), so handlers are keyed by
// event name — a single flat list would let a progress frame reach the
// changed-event listener and prove nothing.
const eventMocks = vi.hoisted(() => ({
  listen: vi.fn(),
  // Real `listen` hands the handler a Tauri Event: { event, id, payload }.
  handlers: [] as Array<{
    event: string;
    handler: (event: { payload: unknown }) => void;
  }>,
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: eventMocks.listen }));

const toastMocks = vi.hoisted(() => ({
  showErrorToast: vi.fn(),
  showSuccessToast: vi.fn(),
}));
vi.mock("../../../../utils/simpleToast", () => ({
  showErrorToast: toastMocks.showErrorToast,
  showSuccessToast: toastMocks.showSuccessToast,
}));

const errorMocks = vi.hoisted(() => ({ captureError: vi.fn() }));
vi.mock("../../../../utils/errorLog", () => ({
  captureError: errorMocks.captureError,
}));

// SettingsTab pulls these in; stub the heavy/irrelevant ones so the
// integration test mounts the real FallbackEngineSection only.
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("../../../../utils/downloadPath", () => ({
  getEffectiveDownloadPath: vi.fn().mockResolvedValue(""),
  setCustomDownloadPath: vi.fn(),
}));
vi.mock("../../../../utils/cache", () => ({
  clearAppCache: vi.fn(),
  getCacheSizes: vi.fn().mockResolvedValue([]),
  getFallbackEngineSize: vi.fn().mockResolvedValue(null),
  removeFallbackEngine: vi.fn(),
  FALLBACK_ENGINE_ID: "fallback_engine",
  CACHE_CATEGORY_LABELS: {
    metadata: "Song information cache",
    files: "File list cache",
    covers: "Covers and thumbnails",
    prefetch: "Preloaded data",
  },
}));
vi.mock("../../components/LanguageDropdown", () => ({
  LanguageDropdown: () => null,
}));
vi.mock("../../components/ThemeDropdown", () => ({ ThemeDropdown: () => null }));
vi.mock("../../components/CreditsSection", () => ({ CreditsSection: () => null }));
vi.mock("../../components/ErrorLogSection", () => ({
  ErrorLogSection: () => null,
}));

function routeInvoke(handlers: {
  status?: () => Promise<unknown>;
  install?: () => Promise<unknown>;
}) {
  invokeMock.mockImplementation((command: string) => {
    if (command === STATUS_COMMAND) {
      return handlers.status !== undefined
        ? handlers.status()
        : Promise.resolve(notInstalled());
    }
    if (command === INSTALL_COMMAND) {
      return handlers.install !== undefined
        ? handlers.install()
        : Promise.resolve(installed());
    }
    return Promise.resolve(undefined);
  });
}

function statusCalls(): number {
  return invokeMock.mock.calls.filter(
    (call) => (call as unknown as [string])[0] === STATUS_COMMAND,
  ).length;
}

async function pushEvent(eventName: string, payload: unknown): Promise<void> {
  await act(async () => {
    for (const entry of [...eventMocks.handlers]) {
      if (entry.event === eventName) entry.handler({ payload });
    }
    await Promise.resolve();
  });
}

async function pushChanged(payload: unknown): Promise<void> {
  await pushEvent(CHANGED_EVENT, payload);
}

beforeEach(() => {
  invokeMock.mockReset();
  toastMocks.showErrorToast.mockReset();
  toastMocks.showSuccessToast.mockReset();
  errorMocks.captureError.mockReset();
  eventMocks.listen.mockReset();
  eventMocks.handlers.length = 0;
  eventMocks.listen.mockImplementation(
    (name: string, handler: (event: { payload: unknown }) => void) => {
      eventMocks.handlers.push({ event: name, handler });
      return Promise.resolve(vi.fn());
    },
  );
  routeInvoke({});
});

afterEach(() => {
  cleanup();
});

describe("FallbackEngineSection — settled-change event (removal elsewhere)", () => {
  // BUG 2: the cache dialog removes this engine. Without an announcement the
  // row keeps offering "Reinstall" for a file that no longer exists.
  it("switches to Download when a notInstalled status is announced", async () => {
    routeInvoke({ status: () => Promise.resolve(installed()) });
    render(<FallbackEngineSection />);

    // Settled on the installed facts first.
    await waitFor(() => {
      expect(
        screen.getByTestId("fallback-engine-action").textContent,
      ).toContain("Reinstall");
    });
    expect(screen.getByTestId("fallback-engine-installed")).toBeTruthy();

    await pushChanged(notInstalled());

    await waitFor(() => {
      expect(
        screen.getByTestId("fallback-engine-action").textContent,
      ).toContain("Download");
    });
    // The installed line is gone, replaced by the honest not-installed copy.

    expect(screen.getByText("Not installed · optional")).toBeTruthy();
    // Applying the payload must not need a re-read.
    expect(statusCalls()).toBe(1);
  });

  it("re-reads the status when the announced payload is unusable", async () => {
    routeInvoke({ status: () => Promise.resolve(installed()) });
    render(<FallbackEngineSection />);
    await waitFor(() => {
      expect(
        screen.getByTestId("fallback-engine-action").textContent,
      ).toContain("Reinstall");
    });

    // Drifted payload: a re-read is the only safe answer.
    routeInvoke({ status: () => Promise.resolve(notInstalled()) });
    await pushChanged({ nonsense: true });

    await waitFor(() => {
      expect(statusCalls()).toBe(2);
    });
    await waitFor(() => {
      expect(
        screen.getByTestId("fallback-engine-action").textContent,
      ).toContain("Download");
    });
  });

  it("ignores an announcement while an install is in flight", async () => {
    routeInvoke({
      status: () => Promise.resolve(installed()),
      install: () => new Promise<unknown>(() => {}),
    });
    render(<FallbackEngineSection />);
    fireEvent.click(await screen.findByTestId("fallback-engine-action"));

    // A stale announcement from the pre-install disk.
    await pushChanged(notInstalled());

    // The install owns the row: the announcement is ignored, so the row keeps
    // the installed facts and never shows the not-installed copy underneath.
    expect(screen.queryByText(/Not installed · optional/)).toBeNull();
    expect(screen.getByTestId("fallback-engine-installed")).toBeTruthy();
    expect(screen.getByTestId("fallback-engine-action").textContent).toContain(
      "Reinstall",
    );
  });

  it("does not lower the row to not-installed on a stale status read after settling", async () => {
    // BUG 4 (root cause): the mount read is still in flight when the install
    // finishes. Its reply describes the PRE-install disk; applying it late used
    // to flip "installed" back to "Download".
    let resolveInitialStatus!: (value: unknown) => void;
    invokeMock.mockImplementation((command: string) => {
      if (command === STATUS_COMMAND) {
        return new Promise((resolve) => {
          resolveInitialStatus = resolve;
        });
      }
      return Promise.resolve(installed());
    });

    render(<FallbackEngineSection />);
    // Still checking, and the action is available.
    expect(screen.getByTestId("fallback-engine-checking")).toBeTruthy();
    fireEvent.click(screen.getByTestId("fallback-engine-action"));

    await waitFor(() => {
      expect(
        screen.getByTestId("fallback-engine-action").textContent,
      ).toContain("Reinstall");
    });

    // The pre-install reply now lands.
    await act(async () => {
      resolveInitialStatus(notInstalled());
      await Promise.resolve();
    });

    // The settled install must survive the stale read.
    expect(screen.getByTestId("fallback-engine-action").textContent).toContain(
      "Reinstall",
    );
    expect(screen.getByTestId("fallback-engine-installed")).toBeTruthy();
    expect(screen.queryByText(/Not installed · optional/)).toBeNull();
  });
});
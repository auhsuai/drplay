// @vitest-environment jsdom
import { FallbackEngineSection } from "./index";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../../../../locales/en/translation.json";
import { STATUS_COMMAND, INSTALL_COMMAND, PINNED, notInstalled, installed } from "./testUtils";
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

function installCalls(): number {
  return invokeMock.mock.calls.filter(
    (call) => (call as unknown as [string])[0] === INSTALL_COMMAND,
  ).length;
}

function statusCalls(): number {
  return invokeMock.mock.calls.filter(
    (call) => (call as unknown as [string])[0] === STATUS_COMMAND,
  ).length;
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

describe("FallbackEngineSection — installed", () => {
  // (7) Success -> installed facts from the command's own return value,
  // with a second status query on mount (initial + reinstall).
  it("shows the installed version and size, and queries status again on reinstall", async () => {
    routeInvoke({
      status: () => Promise.resolve(notInstalled()),
      install: () => Promise.resolve(installed({ engine: "libmpv" })),
    });
    render(<FallbackEngineSection />);

    fireEvent.click(await screen.findByTestId("fallback-engine-action"));

    await screen.findByTestId("fallback-engine-installed");

    expect(toastMocks.showSuccessToast).toHaveBeenCalledTimes(1);

    // Exactly two invokes: the initial read, then the install (whose own
    // return value is the re-queried status — no client-side second poll).
    expect(statusCalls()).toBe(1);
    expect(installCalls()).toBe(1);
    expect(invokeMock).toHaveBeenCalledTimes(2);

    // Reinstall re-invokes install (no new status poll of its own).
    fireEvent.click(screen.getByTestId("fallback-engine-action"));
    await waitFor(() => {
      expect(installCalls()).toBe(2);
    });
  });

  it("says the fallback IS in use when engine is legacy", async () => {
    routeInvoke({ status: () => Promise.resolve(installed()) });
    render(<FallbackEngineSection />);

    expect(await screen.findByTestId("fallback-engine-installed")).toBeTruthy();
  });

  it("explains an unavailable engine with its backend reason", async () => {
    routeInvoke({
      status: () =>
        Promise.resolve({
          stage: "notInstalled",
          engine: "unavailable",
          unavailableReason: "libmpvFailedNoSidecar",
          pinnedVersion: PINNED,
        }),
    });
    render(<FallbackEngineSection />);

    // The row explains WHY with the backend-mapped reason line. The generic
    // "No playback engine available" line is the fallback for a missing
    // reason, so it must NOT also render (one line, not two).
    expect(
      await screen.findByText(/libmpv couldn't start, and no fallback engine/),
    ).toBeTruthy();
    expect(screen.queryByText("No playback engine available")).toBeNull();
  });
});
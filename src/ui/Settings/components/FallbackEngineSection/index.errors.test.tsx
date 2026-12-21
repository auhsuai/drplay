// @vitest-environment jsdom
import { FallbackEngineSection } from "./index";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../../../../locales/en/translation.json";
import { STATUS_COMMAND, INSTALL_COMMAND, notInstalled, installed, rejectWire } from "./testUtils";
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

describe("FallbackEngineSection — errors", () => {
  // (9) Error is persistent and localized per code; the row action retries.
  it("shows a persistent localized error and retries through the row action", async () => {
    routeInvoke({
      install: () =>
        rejectWire("checksum_mismatch: the archive failed its integrity check"),
    });
    render(<FallbackEngineSection />);
    fireEvent.click(await screen.findByTestId("fallback-engine-action"));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(
      "The downloaded file failed its integrity check",
    );
    // Raw backend text is not rendered: the code maps to localized copy and
    // the full detail goes to the error log instead.
    expect(alert.textContent).not.toContain("checksum_mismatch:");
    expect(toastMocks.showErrorToast).toHaveBeenCalledWith(
      "Couldn't install the fallback engine. Please try again.",
      { duration: 4000 },
    );
    // Stays on screen (no auto-dismiss, no timer).
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByRole("alert")).toBeTruthy();

    // The row action is the retry affordance: a real second install.
    routeInvoke({ install: () => Promise.resolve(installed()) });
    fireEvent.click(screen.getByTestId("fallback-engine-action"));
    await waitFor(() => {
      expect(installCalls()).toBe(2);
    });
    await waitFor(() => {
      expect(screen.queryByRole("alert")).toBeNull();
    });
  });

  it("falls back to a generic message for an unknown code", async () => {
    routeInvoke({
      install: () => rejectWire("brand_new_code: something odd"),
    });
    render(<FallbackEngineSection />);
    fireEvent.click(await screen.findByTestId("fallback-engine-action"));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(
      "Couldn't install the fallback engine. Please try again. If it still fails, check the error log in Settings.",
    );
  });

  // (10) A failed UPDATE keeps the previously installed facts visible.
  it("keeps the installed facts visible when a later install fails", async () => {
    routeInvoke({
      status: () => Promise.resolve(installed({ engine: "legacy" })),
      install: () => rejectWire("network: connection reset"),
    });
    render(<FallbackEngineSection />);

    // Installed facts are on screen first (the engine line is the visible
    // proof that a validated install is being reported).
    expect(await screen.findByTestId("fallback-engine-installed")).toBeTruthy();

    fireEvent.click(screen.getByTestId("fallback-engine-action"));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(
      "Couldn't connect to the download server",
    );
    // The facts did NOT get replaced by an error state.
    expect(screen.getByTestId("fallback-engine-installed")).toBeTruthy();
  });

  it("reports a failed initial status read inline without claiming a stage", async () => {
    routeInvoke({
      status: () => rejectWire("path_unavailable: no local data dir"),
    });
    render(<FallbackEngineSection />);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(
      "DrPlay can't access its application data folder",
    );
    expect(screen.queryByText(/Not installed · optional/)).toBeNull();
    // The row action re-reads the status instead of installing blindly.
    routeInvoke({ status: () => Promise.resolve(notInstalled()) });
    fireEvent.click(screen.getByTestId("fallback-engine-action"));
    await waitFor(() => {
      expect(screen.getByText("Not installed · optional")).toBeTruthy();
    });
    expect(installCalls()).toBe(0);
  });
});
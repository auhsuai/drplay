// @vitest-environment jsdom
// Unit tests for simpleToast: className variant contract (mirrors what
// SettingsTab.toast.test.tsx asserts for the success branch), duration
// clamping (0/negative must not crash and must remove the toast fast).
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { showErrorToast, showSuccessToast } from "./simpleToast";

describe("simpleToast", () => {
  beforeEach(() => {
    document.body.innerHTML = '<div id="content-area"></div>';
    vi.useFakeTimers();
  });

  afterEach(() => {
    document.body.innerHTML = "";
    vi.useRealTimers();
  });

  it("showErrorToast appends a .app-toast--error element with the message", () => {
    showErrorToast("boom");

    const el = document.querySelector(".app-toast--error");
    expect(el).not.toBeNull();
    expect(el?.className).toBe("app-toast app-toast--error");
    expect(el?.getAttribute("role")).toBe("alert");
    expect(el?.textContent).toBe("boom");
    expect(document.querySelector(".app-toast--success")).toBeNull();
  });

  it("showSuccessToast appends a .app-toast--success element with the message", () => {
    showSuccessToast("ok");

    const el = document.querySelector(".app-toast--success");
    expect(el).not.toBeNull();
    expect(el?.className).toBe("app-toast app-toast--success");
    expect(el?.getAttribute("role")).toBe("status");
    expect(el?.textContent).toBe("ok");
    expect(document.querySelector(".app-toast--error")).toBeNull();
  });

  it("BUG regression: toast mounts to document.body, never into #content-area", () => {
    // The AppShell content wrapper carries a scale property, so it always
    // forms its own stacking context — a toast inside #content-area can
    // never compete with root-context overlays regardless of z-index.
    showErrorToast("boom");

    const el = document.querySelector(".app-toast");
    expect(el?.parentElement).toBe(document.body);
  });

  it("removes the toast after default duration (4000ms) + fade-out (200ms)", () => {
    showErrorToast("boom");

    vi.advanceTimersByTime(4000);
    expect(document.querySelector(".app-toast")).not.toBeNull();
    vi.advanceTimersByTime(200);
    expect(document.querySelector(".app-toast")).toBeNull();
  });

  it("honors a duration override", () => {
    showSuccessToast("ok", { duration: 100 });

    vi.advanceTimersByTime(99);
    expect(document.querySelector(".app-toast")).not.toBeNull();
    vi.advanceTimersByTime(1 + 200);
    expect(document.querySelector(".app-toast")).toBeNull();
  });

  it("duration 0 removes the toast quickly without crash", () => {
    expect(() => {
      showErrorToast("boom", { duration: 0 });
    }).not.toThrow();

    vi.advanceTimersByTime(200);
    expect(document.querySelector(".app-toast")).toBeNull();
  });

  it("negative duration does not crash and the toast disappears", () => {
    expect(() => {
      showErrorToast("boom", { duration: -500 });
    }).not.toThrow();

    vi.advanceTimersByTime(200);
    expect(document.querySelector(".app-toast")).toBeNull();
  });

  it("second toast replaces the first immediately (only one .app-toast in DOM)", () => {
    showErrorToast("A");
    showErrorToast("B");

    expect(document.querySelectorAll(".app-toast").length).toBe(1);
    expect(document.querySelector(".app-toast")?.textContent).toBe("B");
  });

  it("replacing a toast does not inherit the old toast's timer", () => {
    showErrorToast("A");
    vi.advanceTimersByTime(100);
    showErrorToast("B");

    // A (4000ms) would have started fading at t=4000: B must still be alive.
    vi.advanceTimersByTime(3900);
    expect(document.querySelector(".app-toast")?.textContent).toBe("B");
    // A would have been removed at t=4200: still no early removal of B.
    vi.advanceTimersByTime(200);
    expect(document.querySelector(".app-toast")?.textContent).toBe("B");
    // B's own lifecycle: 4000ms (from B's show at t=100) + 200ms fade.
    vi.advanceTimersByTime(100);
    expect(document.querySelector(".app-toast")).toBeNull();
  });

  it("after a toast expires naturally, the next toast works", () => {
    showErrorToast("A");
    vi.advanceTimersByTime(4200);
    expect(document.querySelector(".app-toast")).toBeNull();

    showErrorToast("B");
    expect(document.querySelector(".app-toast")?.textContent).toBe("B");
    vi.advanceTimersByTime(4200);
    expect(document.querySelector(".app-toast")).toBeNull();
  });

  it("sanitizes leaked source URLs and source names in error toasts", () => {
    showErrorToast(
      "error sending request for url (https://www.hhpanda.st/x?token=secret123)",
    );
    const text = document.querySelector(".app-toast--error")?.textContent ?? "";
    expect(text).not.toMatch(/hhpanda|secret123|https?:\/\//i);
    expect(text).toContain("video-source-1");
  });
});

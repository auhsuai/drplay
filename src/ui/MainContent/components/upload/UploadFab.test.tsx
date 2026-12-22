// @vitest-environment jsdom
// Floating upload bubble: click opens the panel, drag moves it freely then
// snaps to the nearest bottom corner and persists that corner under its own
// localStorage key. A pointercancel / lost capture reverts to the saved corner.
// During a drag the button moves with an inline translate3d transform (no
// layout reads or React state updates per pointermove).
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, fireEvent, cleanup, screen } from "@testing-library/react";
import { UploadFab } from "./UploadFab";
import type {
  UploadFabBehavior,
  UploadFabCorner,
} from "../../../../utils/uploadFabPosition";

const UPLOAD_KEY = "drplay.uploadFab.corner";
const DOWNLOAD_KEY = "drplay.downloadFab.position";
const BADGE_CLASS =
  "absolute -top-1.5 -right-1.5 rounded-full bg-brand-primary text-white text-[10px] leading-none font-semibold px-1.5 py-1 pointer-events-none";
const DANGER_BADGE_CLASS =
  "absolute -top-1.5 -right-1.5 rounded-full bg-red-600 text-white text-[10px] leading-none font-semibold px-1.5 py-1 pointer-events-none";

function mockContainerRect(button: HTMLElement, width = 800, height = 600) {
  const container = button.parentElement;
  if (!container) throw new Error("FAB has no parent container");
  Object.defineProperty(button, "offsetParent", {
    value: container,
    configurable: true,
  });
  vi.spyOn(container, "getBoundingClientRect").mockReturnValue({
    width,
    height,
    top: 0,
    left: 0,
    right: width,
    bottom: height,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  });
  return container;
}

function renderFab(
  overrides?: Partial<{
    visible: boolean;
    badgeTone: "brand" | "danger";
    corner: UploadFabCorner;
    behavior: UploadFabBehavior;
    onCornerChange: (corner: UploadFabCorner) => void;
  }>,
) {
  const onClick = vi.fn();
  const view = render(
    <div style={{ position: "relative" }}>
      <UploadFab
        visible={overrides?.visible ?? true}
        onClick={onClick}
        badge="3"
        badgeTone={overrides?.badgeTone}
        label="Uploads"
        corner={overrides?.corner}
        behavior={overrides?.behavior}
        onCornerChange={overrides?.onCornerChange}
      />
    </div>,
  );
  return { onClick, ...view };
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("UploadFab", () => {
  it("is hidden when not visible", () => {
    renderFab({ visible: false });
    expect(screen.queryByTestId("upload-fab")).toBeNull();
  });

  it("renders a borderless translucent bubble and keeps the badge intact", () => {
    renderFab();
    const button = screen.getByTestId("upload-fab");
    const tokens = button.className.split(/\s+/);

    expect(tokens.some((token) => token.includes("border"))).toBe(false);
    expect(tokens).toContain("bg-white/80");
    expect(tokens).toContain("dark:bg-[#2a2b2f]/80");
    expect(tokens).not.toContain("bg-white");
    expect(tokens).not.toContain("dark:bg-[#2a2b2f]");
    expect(button.querySelector("svg.lucide-upload")).not.toBeNull();

    const badge = screen.getByText("3");
    expect(badge.className).toBe(BADGE_CLASS);
    expect(button.getAttribute("title")).toBe("Uploads");
  });

  it("paints the badge red when the only remaining attention is failures", () => {
    renderFab({ badgeTone: "danger" });
    expect(screen.getByText("3").className).toBe(DANGER_BADGE_CLASS);
  });

  it("calls onCornerChange when a drag snaps to the other corner", () => {
    const onCornerChange = vi.fn();
    renderFab({ corner: "bottom-left", onCornerChange });
    const button = screen.getByTestId("upload-fab");
    mockContainerRect(button, 800, 600);

    fireEvent.pointerDown(button, {
      pointerId: 1,
      button: 0,
      clientX: 100,
      clientY: 500,
    });
    fireEvent.pointerMove(button, {
      pointerId: 1,
      clientX: 600,
      clientY: 500,
    });
    fireEvent.pointerUp(button, {
      pointerId: 1,
      clientX: 600,
      clientY: 500,
    });

    expect(onCornerChange).toHaveBeenCalledTimes(1);
    expect(onCornerChange).toHaveBeenCalledWith("bottom-right");
  });

  it("renders a controlled corner and still uses the 5px click threshold", () => {
    const { onClick } = renderFab({ corner: "bottom-right" });
    const button = screen.getByTestId("upload-fab");
    expect(button.style.right).toBe("16px");
    expect(button.style.bottom).toBe("16px");
    expect(button.style.left).toBe("");
    mockContainerRect(button, 800, 600);

    fireEvent.pointerDown(button, {
      pointerId: 1,
      button: 0,
      clientX: 700,
      clientY: 500,
    });
    fireEvent.pointerMove(button, {
      pointerId: 1,
      clientX: 704,
      clientY: 500,
    });
    expect(button.style.transform).toBe("");
    fireEvent.pointerUp(button, {
      pointerId: 1,
      clientX: 704,
      clientY: 500,
    });
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("defaults to the bottom-left corner and restores a persisted bottom-right corner", () => {
    renderFab();
    let button = screen.getByTestId("upload-fab");
    expect(button.style.left).toBe("16px");
    expect(button.style.bottom).toBe("16px");
    cleanup();

    localStorage.setItem(UPLOAD_KEY, "bottom-right");
    renderFab();
    button = screen.getByTestId("upload-fab");
    expect(button.style.right).toBe("16px");
    expect(button.style.bottom).toBe("16px");
    expect(button.style.left).toBe("");
  });

  it("falls back to bottom-left for invalid or broken stored values", () => {
    localStorage.setItem(UPLOAD_KEY, "top-right");
    renderFab();
    expect(screen.getByTestId("upload-fab").style.left).toBe("16px");
    cleanup();

    localStorage.setItem(UPLOAD_KEY, "{broken");
    renderFab();
    expect(screen.getByTestId("upload-fab").style.left).toBe("16px");
  });

  it("a click (under 5px) opens the panel once without changing corner or storage", () => {
    localStorage.setItem(UPLOAD_KEY, "bottom-right");
    const { onClick } = renderFab();
    const button = screen.getByTestId("upload-fab");
    mockContainerRect(button, 800, 600);

    fireEvent.pointerDown(button, { pointerId: 1, clientX: 700, clientY: 500 });
    fireEvent.pointerMove(button, { pointerId: 1, clientX: 704, clientY: 500 });
    fireEvent.pointerUp(button, { pointerId: 1, clientX: 704, clientY: 500 });
    // The browser's synthetic click after pointerup must not double-fire.
    fireEvent.click(button);

    expect(onClick).toHaveBeenCalledTimes(1);
    expect(button.style.right).toBe("16px");
    expect(button.style.bottom).toBe("16px");
    expect(localStorage.getItem(UPLOAD_KEY)).toBe("bottom-right");
  });

  it("a keyboard/synthetic click without pointer events opens the panel once", () => {
    const { onClick } = renderFab();
    fireEvent.click(screen.getByTestId("upload-fab"));
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("a drag over 5px moves freely, snaps to bottom-right on release, persists it and does not open the panel", () => {
    const { onClick } = renderFab();
    const button = screen.getByTestId("upload-fab");
    mockContainerRect(button, 800, 600);

    // Default bottom-left origin: (16, 536). Move +500,-100 => (516, 436).
    // The button stays anchored at its corner and only its transform moves.
    fireEvent.pointerDown(button, { pointerId: 1, clientX: 100, clientY: 500 });
    fireEvent.pointerMove(button, { pointerId: 1, clientX: 600, clientY: 400 });

    // Mid-drag: free position via translate3d, not snapped, not persisted yet.
    expect(button.style.left).toBe("16px");
    expect(button.style.bottom).toBe("16px");
    expect(button.style.transform).toContain("translate3d(500px, -100px");
    expect(button.style.top).toBe("");
    expect(localStorage.getItem(UPLOAD_KEY)).toBeNull();

    fireEvent.pointerUp(button, { pointerId: 1, clientX: 600, clientY: 400 });
    // Synthetic click after drag must not open the panel.
    fireEvent.click(button);

    expect(onClick).not.toHaveBeenCalled();
    expect(button.style.right).toBe("16px");
    expect(button.style.bottom).toBe("16px");
    expect(localStorage.getItem(UPLOAD_KEY)).toBe("bottom-right");
    expect(localStorage.getItem(DOWNLOAD_KEY)).toBeNull();
  });

  it("snaps back to bottom-left when dropped on the left half, and can snap right again", () => {
    localStorage.setItem(UPLOAD_KEY, "bottom-right");
    const { onClick } = renderFab();
    const button = screen.getByTestId("upload-fab");
    mockContainerRect(button, 800, 600);

    // Origin bottom-right: (736, 536). Move -500,0 => (236, 536).
    fireEvent.pointerDown(button, { pointerId: 1, clientX: 700, clientY: 500 });
    fireEvent.pointerMove(button, { pointerId: 1, clientX: 200, clientY: 500 });
    expect(button.style.right).toBe("16px");
    expect(button.style.transform).toContain("translate3d(-500px, 0px");
    fireEvent.pointerUp(button, { pointerId: 1, clientX: 200, clientY: 500 });

    expect(onClick).not.toHaveBeenCalled();
    expect(button.style.left).toBe("16px");
    expect(button.style.bottom).toBe("16px");
    expect(localStorage.getItem(UPLOAD_KEY)).toBe("bottom-left");
  });

  it("drag clamps inside the content area before snapping", () => {
    renderFab();
    const button = screen.getByTestId("upload-fab");
    mockContainerRect(button, 800, 600);

    fireEvent.pointerDown(button, { pointerId: 1, clientX: 100, clientY: 500 });
    fireEvent.pointerMove(button, {
      pointerId: 1,
      clientX: 5000,
      clientY: 5000,
    });
    // Clamped drop: x=736, y=536 => offset from bottom-left origin (16,536).
    expect(button.style.transform).toContain("translate3d(720px, 0px");

    fireEvent.pointerUp(button, { pointerId: 1, clientX: 5000, clientY: 5000 });
    expect(button.style.right).toBe("16px");
    expect(button.style.bottom).toBe("16px");
    expect(localStorage.getItem(UPLOAD_KEY)).toBe("bottom-right");
  });

  it("pointercancel exits the drag safely and reverts to the saved corner without overwriting storage", () => {
    localStorage.setItem(UPLOAD_KEY, "bottom-right");
    const { onClick } = renderFab();
    const button = screen.getByTestId("upload-fab");
    mockContainerRect(button, 800, 600);

    fireEvent.pointerDown(button, { pointerId: 1, clientX: 700, clientY: 500 });
    fireEvent.pointerMove(button, { pointerId: 1, clientX: 100, clientY: 100 });
    expect(button.style.transform).toContain("translate3d(-600px, -400px");

    fireEvent.pointerCancel(button, { pointerId: 1 });

    expect(button.style.right).toBe("16px");
    expect(button.style.bottom).toBe("16px");
    expect(button.style.transform).toBe("");
    expect(localStorage.getItem(UPLOAD_KEY)).toBe("bottom-right");
    expect(onClick).not.toHaveBeenCalled();
  });

  it("losing pointer capture exits the drag safely and reverts to the saved corner without storage writes", () => {
    const { onClick } = renderFab();
    const button = screen.getByTestId("upload-fab");
    mockContainerRect(button, 800, 600);

    fireEvent.pointerDown(button, { pointerId: 1, clientX: 100, clientY: 500 });
    fireEvent.pointerMove(button, { pointerId: 1, clientX: 600, clientY: 400 });
    expect(button.style.transform).toContain("translate3d(500px, -100px");

    fireEvent.lostPointerCapture(button, { pointerId: 1 });

    expect(button.style.left).toBe("16px");
    expect(button.style.bottom).toBe("16px");
    expect(button.style.transform).toBe("");
    expect(localStorage.getItem(UPLOAD_KEY)).toBeNull();
    expect(onClick).not.toHaveBeenCalled();
  });

  it("does not share state or storage with the download FAB key", () => {
    localStorage.setItem(DOWNLOAD_KEY, JSON.stringify({ x: 200, y: 150 }));
    renderFab();
    const button = screen.getByTestId("upload-fab");
    mockContainerRect(button, 800, 600);
    expect(button.style.left).toBe("16px");

    fireEvent.pointerDown(button, { pointerId: 1, clientX: 100, clientY: 500 });
    fireEvent.pointerMove(button, { pointerId: 1, clientX: 600, clientY: 400 });
    fireEvent.pointerUp(button, { pointerId: 1, clientX: 600, clientY: 400 });

    expect(localStorage.getItem(UPLOAD_KEY)).toBe("bottom-right");
    expect(localStorage.getItem(DOWNLOAD_KEY)).toBe(
      JSON.stringify({ x: 200, y: 150 }),
    );
  });

  it("keeps the chosen corner across hide/show (panel open/close) without touching storage", () => {
    localStorage.setItem(UPLOAD_KEY, "bottom-right");
    const onClick = vi.fn();
    const { rerender } = render(
      <div style={{ position: "relative" }}>
        <UploadFab visible onClick={onClick} badge="3" label="Uploads" />
      </div>,
    );
    expect(screen.getByTestId("upload-fab").style.right).toBe("16px");

    rerender(
      <div style={{ position: "relative" }}>
        <UploadFab
          visible={false}
          onClick={onClick}
          badge="3"
          label="Uploads"
        />
      </div>,
    );
    expect(screen.queryByTestId("upload-fab")).toBeNull();

    rerender(
      <div style={{ position: "relative" }}>
        <UploadFab visible onClick={onClick} badge="3" label="Uploads" />
      </div>,
    );
    expect(screen.getByTestId("upload-fab").style.right).toBe("16px");
    expect(localStorage.getItem(UPLOAD_KEY)).toBe("bottom-right");
  });

  it("aborts an in-flight drag when the bubble hides and re-shows at the saved corner", () => {
    localStorage.setItem(UPLOAD_KEY, "bottom-right");
    const onClick = vi.fn();
    const { rerender } = render(
      <div style={{ position: "relative" }}>
        <UploadFab visible onClick={onClick} badge="3" label="Uploads" />
      </div>,
    );
    const button = screen.getByTestId("upload-fab");
    mockContainerRect(button, 800, 600);

    fireEvent.pointerDown(button, { pointerId: 1, clientX: 700, clientY: 500 });
    fireEvent.pointerMove(button, { pointerId: 1, clientX: 100, clientY: 100 });
    expect(button.style.transform).toContain("translate3d(-600px, -400px");

    rerender(
      <div style={{ position: "relative" }}>
        <UploadFab
          visible={false}
          onClick={onClick}
          badge="3"
          label="Uploads"
        />
      </div>,
    );
    rerender(
      <div style={{ position: "relative" }}>
        <UploadFab visible onClick={onClick} badge="3" label="Uploads" />
      </div>,
    );
    const reshown = screen.getByTestId("upload-fab");
    expect(reshown.style.right).toBe("16px");
    expect(reshown.style.bottom).toBe("16px");
    expect(reshown.style.left).toBe("");
    expect(localStorage.getItem(UPLOAD_KEY)).toBe("bottom-right");
  });

  it("fixed-left anchors bottom-left even when another corner is remembered and ignores drags", () => {
    localStorage.setItem(UPLOAD_KEY, "bottom-right");
    const onCornerChange = vi.fn();
    const { onClick } = renderFab({ behavior: "fixed-left", onCornerChange });
    const button = screen.getByTestId("upload-fab");
    expect(button.style.left).toBe("16px");
    expect(button.style.bottom).toBe("16px");
    expect(button.style.right).toBe("");
    mockContainerRect(button, 800, 600);

    fireEvent.pointerDown(button, { pointerId: 1, clientX: 100, clientY: 500 });
    fireEvent.pointerMove(button, { pointerId: 1, clientX: 600, clientY: 400 });
    fireEvent.pointerUp(button, { pointerId: 1, clientX: 600, clientY: 400 });
    expect(button.style.transform).toBe("");
    expect(onCornerChange).not.toHaveBeenCalled();
    expect(localStorage.getItem(UPLOAD_KEY)).toBe("bottom-right");

    fireEvent.click(button);
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(button.style.left).toBe("16px");
  });

  it("fixed-right anchors bottom-right even when another corner is remembered and ignores drags", () => {
    localStorage.setItem(UPLOAD_KEY, "bottom-left");
    const onCornerChange = vi.fn();
    const { onClick } = renderFab({ behavior: "fixed-right", onCornerChange });
    const button = screen.getByTestId("upload-fab");
    expect(button.style.right).toBe("16px");
    expect(button.style.bottom).toBe("16px");
    expect(button.style.left).toBe("");
    mockContainerRect(button, 800, 600);

    fireEvent.pointerDown(button, { pointerId: 1, clientX: 700, clientY: 500 });
    fireEvent.pointerMove(button, { pointerId: 1, clientX: 100, clientY: 100 });
    fireEvent.pointerUp(button, { pointerId: 1, clientX: 100, clientY: 100 });
    expect(button.style.transform).toBe("");
    expect(onCornerChange).not.toHaveBeenCalled();
    expect(localStorage.getItem(UPLOAD_KEY)).toBe("bottom-left");

    fireEvent.click(button);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("renders nothing when the behaviour is hidden completely", () => {
    renderFab({ behavior: "hidden" });
    expect(screen.queryByTestId("upload-fab")).toBeNull();
  });

  it("renders at bottom-left without throwing when localStorage is blocked", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("Access denied", "SecurityError");
    });

    renderFab();
    const button = screen.getByTestId("upload-fab");
    expect(button.style.left).toBe("16px");
    expect(button.style.bottom).toBe("16px");
    expect(warn).toHaveBeenCalled();
  });
});

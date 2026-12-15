// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { FolderBreadcrumb } from "./FolderBreadcrumb";

// Long history so the breadcrumb would overflow horizontally in a real layout
// (jsdom has no layout, but the scrollLeft math is still exercised). Mirrors
// TopNavigationBar.scroll.test.tsx — the shared hook must keep both donors
// behaviorally identical.
const LONG_HISTORY = Array.from({ length: 25 }, (_, i) => ({
  id: `f${String(i)}`,
  name: `Folder ${String(i)}`,
}));

function renderBreadcrumb(
  overrides: Partial<{
    folderHistory: { id: string; name: string }[];
    currentFolderName: string;
    onBreadcrumbClick: (index: number) => void;
  }> = {},
) {
  return render(
    <FolderBreadcrumb
      folderHistory={LONG_HISTORY}
      currentFolderName="current"
      onBreadcrumbClick={vi.fn()}
      {...overrides}
    />,
  );
}

const getScroller = () =>
  document.querySelector(".hide-scrollbar") as HTMLDivElement;

// jsdom has no layout: scrollWidth is a constant 0 from Element-impl, so the
// "scroll to the end" assertions stub the accessor for the duration of a test
// and restore the original descriptor afterwards.
const SCROLL_WIDTH_PX = 640;
const originalScrollWidth = Object.getOwnPropertyDescriptor(
  Element.prototype,
  "scrollWidth",
);

function stubScrollWidth(px: number) {
  Object.defineProperty(Element.prototype, "scrollWidth", {
    configurable: true,
    get: () => px,
  });
}

function restoreScrollWidth() {
  if (originalScrollWidth) {
    Object.defineProperty(
      Element.prototype,
      "scrollWidth",
      originalScrollWidth,
    );
  }
}

describe("FolderBreadcrumb horizontal scroll (wheel + drag, P2-10-2)", () => {
  afterEach(() => {
    cleanup();
  });

  it("chuột wheel (deltaY) cuộn ngang breadcrumb + preventDefault", () => {
    renderBreadcrumb();
    const el = getScroller();
    const evt = new WheelEvent("wheel", {
      deltaY: 120,
      deltaX: 0,
      cancelable: true,
      bubbles: true,
    });
    el.dispatchEvent(evt);
    expect(evt.defaultPrevented).toBe(true);
    expect(el.scrollLeft).toBe(120);
  });

  it("trackpad wheel (deltaX) vẫn cuộn ngang", () => {
    renderBreadcrumb();
    const el = getScroller();
    el.dispatchEvent(
      new WheelEvent("wheel", { deltaX: 40, deltaY: 0, cancelable: true }),
    );
    expect(el.scrollLeft).toBe(40);
  });

  it("deltaX + deltaY cộng dồn (chuyển chéo trackpad)", () => {
    renderBreadcrumb();
    const el = getScroller();
    el.dispatchEvent(
      new WheelEvent("wheel", { deltaX: 30, deltaY: 70, cancelable: true }),
    );
    expect(el.scrollLeft).toBe(100);
  });

  it("click thuần (pointerdown không di chuyển) KHÔNG gọi setPointerCapture", () => {
    renderBreadcrumb();
    const el = getScroller();
    const captureSpy = vi.fn();
    el.setPointerCapture = captureSpy;
    fireEvent.pointerDown(el, { clientX: 100, pointerId: 7 });
    expect(captureSpy).not.toHaveBeenCalled();
    expect(el.scrollLeft).toBe(0);
  });

  it("di chuyển dưới ngưỡng drag (5px) không bắt đầu drag", () => {
    renderBreadcrumb();
    const el = getScroller();
    const captureSpy = vi.fn();
    el.setPointerCapture = captureSpy;
    fireEvent.pointerDown(el, { clientX: 100, pointerId: 8 });
    fireEvent.pointerMove(el, { clientX: 97, pointerId: 8 });
    expect(captureSpy).not.toHaveBeenCalled();
    expect(el.scrollLeft).toBe(0);
  });

  it("drag chuột cuộn ngang theo clientX, kết thúc khi pointerup", () => {
    renderBreadcrumb();
    const el = getScroller();
    const captureSpy = vi.fn();
    el.setPointerCapture = captureSpy;
    fireEvent.pointerDown(el, { clientX: 100, pointerId: 1 });
    fireEvent.pointerMove(el, { clientX: 50, pointerId: 1 });
    expect(captureSpy).toHaveBeenCalled();
    expect(el.scrollLeft).toBe(50);
    fireEvent.pointerMove(el, { clientX: 0, pointerId: 1 });
    expect(el.scrollLeft).toBe(100);
    fireEvent.pointerUp(el, { clientX: 0, pointerId: 1 });
    fireEvent.pointerMove(el, { clientX: 200, pointerId: 1 });
    expect(el.scrollLeft).toBe(100);
  });
});

describe("FolderBreadcrumb crumbs are native buttons (P2-10-7)", () => {
  afterEach(() => {
    cleanup();
  });

  it("renders a real <button type=button> and reports the crumb index on click", () => {
    const onBreadcrumbClick = vi.fn();
    renderBreadcrumb({
      folderHistory: [
        { id: "f0", name: "Folder A" },
        { id: "f1", name: "Folder B" },
      ],
      onBreadcrumbClick,
    });

    const crumb = screen.getByRole("button", { name: "Folder A" });
    expect(crumb.tagName).toBe("BUTTON");
    expect(crumb.getAttribute("type")).toBe("button");

    fireEvent.click(crumb);
    expect(onBreadcrumbClick).toHaveBeenCalledWith(0);

    fireEvent.click(screen.getByRole("button", { name: "Folder B" }));
    expect(onBreadcrumbClick).toHaveBeenCalledWith(1);
  });

  it("click breadcrumb vẫn hoạt động sau pointerdown/up không di chuyển", () => {
    const onBreadcrumbClick = vi.fn();
    renderBreadcrumb({
      folderHistory: [{ id: "f1", name: "Folder A" }],
      onBreadcrumbClick,
    });
    const el = getScroller();
    fireEvent.pointerDown(el, { clientX: 100, pointerId: 2 });
    fireEvent.pointerUp(el, { clientX: 100, pointerId: 2 });
    expect(el.scrollLeft).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: "Folder A" }));
    expect(onBreadcrumbClick).toHaveBeenCalledWith(0);
  });
});

describe("FolderBreadcrumb grab cursor", () => {
  afterEach(() => {
    cleanup();
  });

  it("container cuộn có cursor-grab + active:cursor-grabbing", () => {
    renderBreadcrumb();
    const el = getScroller();
    expect(el.className).toContain("cursor-grab");
    expect(el.className).toContain("active:cursor-grabbing");
  });

  it("không ghi đè cursor của nút crumb (nút vẫn bấm được)", () => {
    renderBreadcrumb({ folderHistory: [{ id: "f1", name: "Folder A" }] });
    const crumb = screen.getByRole("button", { name: "Folder A" });
    expect(crumb.className).not.toContain("cursor-grab");
    expect(crumb.className).not.toContain("cursor-grabbing");
  });
});

describe("FolderBreadcrumb auto-scroll to end on folder change", () => {
  afterEach(() => {
    cleanup();
    restoreScrollWidth();
  });

  it("mount lần đầu với lịch sử dài → cuộn về cuối (scrollLeft = scrollWidth)", () => {
    stubScrollWidth(SCROLL_WIDTH_PX);
    renderBreadcrumb();
    expect(getScroller().scrollLeft).toBe(SCROLL_WIDTH_PX);
  });

  it("đi vào folder mới (history dài thêm) → cuộn về cuối", () => {
    stubScrollWidth(SCROLL_WIDTH_PX);
    const { rerender } = renderBreadcrumb({
      folderHistory: LONG_HISTORY.slice(0, 3),
      currentFolderName: "Folder 3",
    });
    const el = getScroller();
    el.scrollLeft = 0;

    rerender(
      <FolderBreadcrumb
        folderHistory={LONG_HISTORY.slice(0, 4)}
        currentFolderName="Folder 4"
        onBreadcrumbClick={vi.fn()}
      />,
    );
    expect(el.scrollLeft).toBe(SCROLL_WIDTH_PX);
  });

  it("back ra folder cha (history ngắn lại, tên đổi) → cuộn về cuối", () => {
    stubScrollWidth(SCROLL_WIDTH_PX);
    const { rerender } = renderBreadcrumb({
      folderHistory: LONG_HISTORY.slice(0, 4),
      currentFolderName: "Folder 4",
    });
    const el = getScroller();
    el.scrollLeft = 0;

    rerender(
      <FolderBreadcrumb
        folderHistory={LONG_HISTORY.slice(0, 3)}
        currentFolderName="Folder 3"
        onBreadcrumbClick={vi.fn()}
      />,
    );
    expect(el.scrollLeft).toBe(SCROLL_WIDTH_PX);
  });

  it("click crumb đổi path qua callback → cuộn về cuối, onClick vẫn đúng index", () => {
    stubScrollWidth(SCROLL_WIDTH_PX);
    const onBreadcrumbClick = vi.fn();
    const { rerender } = renderBreadcrumb({
      folderHistory: LONG_HISTORY.slice(0, 4),
      currentFolderName: "Folder 4",
      onBreadcrumbClick,
    });
    const el = getScroller();
    el.scrollLeft = 0;

    fireEvent.click(screen.getByRole("button", { name: "Folder 0" }));
    expect(onBreadcrumbClick).toHaveBeenCalledWith(0);

    rerender(
      <FolderBreadcrumb
        folderHistory={[]}
        currentFolderName="Folder 0"
        onBreadcrumbClick={onBreadcrumbClick}
      />,
    );
    expect(el.scrollLeft).toBe(SCROLL_WIDTH_PX);
  });

  it("path không đổi (rerender y hệt) → KHÔNG can thiệp scrollLeft", () => {
    stubScrollWidth(SCROLL_WIDTH_PX);
    const history = LONG_HISTORY.slice(0, 3);
    const { rerender } = renderBreadcrumb({
      folderHistory: history,
      currentFolderName: "Folder 3",
    });
    const el = getScroller();
    el.scrollLeft = 42;

    rerender(
      <FolderBreadcrumb
        folderHistory={history}
        currentFolderName="Folder 3"
        onBreadcrumbClick={vi.fn()}
      />,
    );
    expect(el.scrollLeft).toBe(42);
  });

  it("nhảy ngang: cùng độ sâu + cùng tên folder, khác tổ tiên → vẫn cuộn về cuối", () => {
    stubScrollWidth(SCROLL_WIDTH_PX);
    const { rerender } = renderBreadcrumb({
      folderHistory: [{ id: "a", name: "Music" }],
      currentFolderName: "Music",
    });
    const el = getScroller();
    el.scrollLeft = 0;

    // /A/Music → /B/Music: same depth, same label, different ancestry.
    rerender(
      <FolderBreadcrumb
        folderHistory={[{ id: "b", name: "Music" }]}
        currentFolderName="Music"
        onBreadcrumbClick={vi.fn()}
      />,
    );
    expect(el.scrollLeft).toBe(SCROLL_WIDTH_PX);
  });

  it("drag đang chạy mà path không đổi → auto-scroll không phá drag", () => {
    stubScrollWidth(SCROLL_WIDTH_PX);
    renderBreadcrumb({
      folderHistory: LONG_HISTORY.slice(0, 3),
      currentFolderName: "Folder 3",
    });
    const el = getScroller();
    el.setPointerCapture = vi.fn();
    el.scrollLeft = 0;
    fireEvent.pointerDown(el, { clientX: 100, pointerId: 1 });
    fireEvent.pointerMove(el, { clientX: 40, pointerId: 1 });
    expect(el.scrollLeft).toBe(60);
    fireEvent.pointerMove(el, { clientX: 30, pointerId: 1 });
    expect(el.scrollLeft).toBe(70);
  });
});

describe("FolderBreadcrumb shows the full path (no shrink/truncate)", () => {
  afterEach(() => {
    cleanup();
  });

  it("crumb + separator + current đều shrink-0, current không truncate, container vẫn scroll được", () => {
    renderBreadcrumb({
      folderHistory: [
        { id: "f0", name: "Folder A" },
        { id: "f1", name: "Folder B" },
      ],
      currentFolderName: "A very long current folder name that must stay whole",
    });
    const el = getScroller();
    expect(el.className).toContain("overflow-x-auto");
    expect(el.className).toContain("cursor-grab");

    const crumbA = screen.getByRole("button", { name: "Folder A" });
    const crumbB = screen.getByRole("button", { name: "Folder B" });
    expect(crumbA.className).toContain("shrink-0");
    expect(crumbB.className).toContain("shrink-0");

    const separators = Array.from(el.querySelectorAll("span")).filter(
      (node) => node.textContent === "/",
    );
    expect(separators).toHaveLength(2);
    for (const separator of separators) {
      expect(separator.className).toContain("shrink-0");
    }

    const current = screen.getByText(
      "A very long current folder name that must stay whole",
    );
    expect(current.className).not.toContain("truncate");
    expect(current.className).toContain("shrink-0");
  });
});

describe("FolderBreadcrumb drag tracking + click suppression", () => {
  afterEach(() => {
    cleanup();
  });

  it("drag bắt đầu từ crumb button, pointermove trên window vẫn cuộn ngang", () => {
    renderBreadcrumb({
      folderHistory: [{ id: "f1", name: "Folder A" }],
      currentFolderName: "current",
    });
    const el = getScroller();
    const captureSpy = vi.fn();
    el.setPointerCapture = captureSpy;
    const crumb = screen.getByRole("button", { name: "Folder A" });

    fireEvent.pointerDown(crumb, { clientX: 120, pointerId: 11, button: 0 });
    fireEvent.pointerMove(window, { clientX: 60, pointerId: 11 });
    expect(captureSpy).toHaveBeenCalled();
    expect(el.scrollLeft).toBe(60);

    fireEvent.pointerMove(window, { clientX: 20, pointerId: 11 });
    expect(el.scrollLeft).toBe(100);

    fireEvent.pointerUp(window, { clientX: 20, pointerId: 11 });
    fireEvent.pointerMove(window, { clientX: 200, pointerId: 11 });
    expect(el.scrollLeft).toBe(100);
  });

  it("drag vượt ngưỡng rồi click kế tiếp KHÔNG gọi onBreadcrumbClick", () => {
    const onBreadcrumbClick = vi.fn();
    renderBreadcrumb({
      folderHistory: [{ id: "f1", name: "Folder A" }],
      currentFolderName: "current",
      onBreadcrumbClick,
    });
    const el = getScroller();
    el.setPointerCapture = vi.fn();
    const crumb = screen.getByRole("button", { name: "Folder A" });

    fireEvent.pointerDown(crumb, { clientX: 100, pointerId: 12, button: 0 });
    fireEvent.pointerMove(window, { clientX: 40, pointerId: 12 });
    expect(el.scrollLeft).toBe(60);
    fireEvent.pointerUp(window, { clientX: 40, pointerId: 12 });
    fireEvent.click(crumb);
    expect(onBreadcrumbClick).not.toHaveBeenCalled();

    // A fresh plain click afterwards must work (suppression flag was reset).
    fireEvent.pointerDown(crumb, { clientX: 50, pointerId: 13, button: 0 });
    fireEvent.pointerUp(crumb, { clientX: 50, pointerId: 13 });
    fireEvent.click(crumb);
    expect(onBreadcrumbClick).toHaveBeenCalledTimes(1);
    expect(onBreadcrumbClick).toHaveBeenCalledWith(0);
  });

  it("drag dưới ngưỡng rồi click vẫn gọi onBreadcrumbClick", () => {
    const onBreadcrumbClick = vi.fn();
    renderBreadcrumb({
      folderHistory: [{ id: "f1", name: "Folder A" }],
      currentFolderName: "current",
      onBreadcrumbClick,
    });
    const el = getScroller();
    const crumb = screen.getByRole("button", { name: "Folder A" });

    fireEvent.pointerDown(crumb, { clientX: 100, pointerId: 14, button: 0 });
    fireEvent.pointerMove(window, { clientX: 97, pointerId: 14 });
    fireEvent.pointerUp(window, { clientX: 97, pointerId: 14 });
    expect(el.scrollLeft).toBe(0);
    fireEvent.click(crumb);
    expect(onBreadcrumbClick).toHaveBeenCalledWith(0);
  });

  it("pointermove ra ngoài el trước khi vượt ngưỡng vẫn bắt đầu drag", () => {
    renderBreadcrumb({
      folderHistory: [{ id: "f1", name: "Folder A" }],
      currentFolderName: "current",
    });
    const el = getScroller();
    el.setPointerCapture = vi.fn();
    const crumb = screen.getByRole("button", { name: "Folder A" });

    fireEvent.pointerDown(crumb, { clientX: 100, pointerId: 15, button: 0 });
    fireEvent.pointerMove(document.body, { clientX: 80, pointerId: 15 });
    expect(el.scrollLeft).toBe(20);
    fireEvent.pointerMove(document.body, { clientX: 50, pointerId: 15 });
    expect(el.scrollLeft).toBe(50);
    fireEvent.pointerUp(document.body, { clientX: 50, pointerId: 15 });
    fireEvent.pointerMove(document.body, { clientX: 0, pointerId: 15 });
    expect(el.scrollLeft).toBe(50);
  });

  it("pointercancel kết thúc drag, không kẹt trạng thái", () => {
    renderBreadcrumb({
      folderHistory: [{ id: "f1", name: "Folder A" }],
      currentFolderName: "current",
    });
    const el = getScroller();
    el.setPointerCapture = vi.fn();
    const crumb = screen.getByRole("button", { name: "Folder A" });

    fireEvent.pointerDown(crumb, { clientX: 100, pointerId: 16, button: 0 });
    fireEvent.pointerMove(window, { clientX: 50, pointerId: 16 });
    expect(el.scrollLeft).toBe(50);
    fireEvent.pointerCancel(window, { clientX: 50, pointerId: 16 });
    fireEvent.pointerMove(window, { clientX: 0, pointerId: 16 });
    expect(el.scrollLeft).toBe(50);

    // A new gesture starts cleanly after cancel.
    fireEvent.pointerDown(crumb, { clientX: 100, pointerId: 17, button: 0 });
    fireEvent.pointerMove(window, { clientX: 70, pointerId: 17 });
    expect(el.scrollLeft).toBe(80);
  });

  it("pointerId khác không ảnh hưởng drag đang chạy", () => {
    renderBreadcrumb({
      folderHistory: [{ id: "f1", name: "Folder A" }],
      currentFolderName: "current",
    });
    const el = getScroller();
    const captureSpy = vi.fn();
    el.setPointerCapture = captureSpy;

    fireEvent.pointerDown(el, { clientX: 100, pointerId: 1, button: 0 });
    fireEvent.pointerMove(window, { clientX: 0, pointerId: 2 });
    expect(captureSpy).not.toHaveBeenCalled();
    expect(el.scrollLeft).toBe(0);

    fireEvent.pointerUp(window, { clientX: 0, pointerId: 2 });
    fireEvent.pointerMove(window, { clientX: 50, pointerId: 1 });
    expect(el.scrollLeft).toBe(50);

    fireEvent.pointerUp(window, { clientX: 50, pointerId: 1 });
    fireEvent.pointerMove(window, { clientX: 0, pointerId: 1 });
    expect(el.scrollLeft).toBe(50);
  });

  it("chỉ primary button mới bắt đầu drag (chuột phải/giữa bỏ qua)", () => {
    renderBreadcrumb({
      folderHistory: [{ id: "f1", name: "Folder A" }],
      currentFolderName: "current",
    });
    const el = getScroller();
    const captureSpy = vi.fn();
    el.setPointerCapture = captureSpy;

    fireEvent.pointerDown(el, { clientX: 100, pointerId: 20, button: 2 });
    fireEvent.pointerMove(window, { clientX: 0, pointerId: 20 });
    expect(captureSpy).not.toHaveBeenCalled();
    expect(el.scrollLeft).toBe(0);
  });
});

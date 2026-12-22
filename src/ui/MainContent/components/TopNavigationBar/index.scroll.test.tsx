// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import type React from "react";
import { TopNavigationBar } from "./TopNavigationBar";
import { useHorizontalScroll } from "../../../hooks/useHorizontalScroll";

// react-i18next has no initialized instance in the node test env (i18n.ts
// touches localStorage at import time), so we stub useTranslation to return
// the defaultValue passed to t(). Only a string defaultValue is returned —
// an options object (interpolation, e.g. t("drive.items_selected", {count}))
// falls back to the key so React never receives an object as a child.
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (_key: string, defaultValue?: unknown) =>
      typeof defaultValue === "string" ? defaultValue : _key,
  }),
}));

interface TopNavProps {
  isSelectionMode: boolean;
  selectedCount: number;
  onClearSelection: () => void;
  onBack: () => void;
  hasHistory: boolean;
  folderHistory: { id: string; name: string }[];
  currentFolderName: string;
  onBreadcrumbClick: (id: string, name: string, index: number) => void;
  searchQuery: string;
  onSearchChange: (query: string) => void;
  sortOption: string;
  onSortChange: (option: string) => void;
  token: string | null;
  onNewFolderClick: () => void;
  isInitialMount: React.RefObject<boolean>;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
}

function makeProps(overrides: Partial<TopNavProps> = {}): TopNavProps {
  return {
    isSelectionMode: false,
    selectedCount: 0,
    onClearSelection: vi.fn(),
    onBack: vi.fn(),
    hasHistory: false,
    folderHistory: [],
    currentFolderName: "root",
    onBreadcrumbClick: vi.fn(),
    searchQuery: "",
    onSearchChange: vi.fn(),
    sortOption: "name",
    onSortChange: vi.fn(),
    token: "token",
    onNewFolderClick: vi.fn(),
    isInitialMount: { current: true },
    searchInputRef: { current: null },
    ...overrides,
  };
}

// Long history so the breadcrumb would overflow horizontally in a real layout
// (jsdom has no layout, but the scrollLeft math is still exercised).
const LONG_HISTORY = Array.from({ length: 25 }, (_, i) => ({
  id: `f${String(i)}`,
  name: `Folder ${String(i)}`,
}));

const getBreadcrumb = () =>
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

// Hook-level harness: the auto-scroll effect is shared by both breadcrumbs, so
// the `enabled = false` / "key unchanged" rules are asserted on the hook itself
// (the components cannot express them: FolderBreadcrumb has no enabled flag and
// TopNavigationBar unmounts its scroller in selection mode).
function HookHarness({
  enabled = true,
  scrollToEndKey,
}: {
  enabled?: boolean;
  scrollToEndKey?: unknown;
}) {
  const ref = useHorizontalScroll(enabled, { scrollToEndKey });
  return <div ref={ref} className="hide-scrollbar" />;
}

describe("TopNavigationBar breadcrumb horizontal scroll (wheel + drag)", () => {
  afterEach(() => {
    cleanup();
  });

  it("chuột wheel (deltaY) cuộn ngang breadcrumb + preventDefault", () => {
    render(
      <TopNavigationBar
        {...makeProps({
          folderHistory: LONG_HISTORY,
          currentFolderName: "current",
        })}
      />,
    );
    const el = getBreadcrumb();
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
    render(
      <TopNavigationBar
        {...makeProps({
          folderHistory: LONG_HISTORY,
          currentFolderName: "current",
        })}
      />,
    );
    const el = getBreadcrumb();
    el.dispatchEvent(
      new WheelEvent("wheel", { deltaX: 40, deltaY: 0, cancelable: true }),
    );
    expect(el.scrollLeft).toBe(40);
  });

  it("deltaX + deltaY cộng dồn (chuyển chéo trackpad)", () => {
    render(
      <TopNavigationBar
        {...makeProps({
          folderHistory: LONG_HISTORY,
          currentFolderName: "current",
        })}
      />,
    );
    const el = getBreadcrumb();
    el.dispatchEvent(
      new WheelEvent("wheel", { deltaX: 30, deltaY: 70, cancelable: true }),
    );
    expect(el.scrollLeft).toBe(100);
  });

  it("click thuần (pointerdown không di chuyển) KHÔNG gọi setPointerCapture", () => {
    render(
      <TopNavigationBar
        {...makeProps({
          folderHistory: LONG_HISTORY,
          currentFolderName: "current",
        })}
      />,
    );
    const el = getBreadcrumb();
    const captureSpy = vi.fn();
    el.setPointerCapture = captureSpy;
    fireEvent.pointerDown(el, { clientX: 100, pointerId: 7 });
    expect(captureSpy).not.toHaveBeenCalled();
    expect(el.scrollLeft).toBe(0);
  });

  it("di chuyển dưới ngưỡng drag (5px) không bắt đầu drag", () => {
    render(
      <TopNavigationBar
        {...makeProps({
          folderHistory: LONG_HISTORY,
          currentFolderName: "current",
        })}
      />,
    );
    const el = getBreadcrumb();
    const captureSpy = vi.fn();
    el.setPointerCapture = captureSpy;
    fireEvent.pointerDown(el, { clientX: 100, pointerId: 8 });
    fireEvent.pointerMove(el, { clientX: 97, pointerId: 8 });
    expect(captureSpy).not.toHaveBeenCalled();
    expect(el.scrollLeft).toBe(0);
  });

  it("drag chuột cuộn ngang theo clientX, kết thúc khi pointerup", () => {
    render(
      <TopNavigationBar
        {...makeProps({
          folderHistory: LONG_HISTORY,
          currentFolderName: "current",
        })}
      />,
    );
    const el = getBreadcrumb();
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

  it("click breadcrumb vẫn hoạt động sau pointerdown/up không di chuyển", () => {
    const onBreadcrumbClick = vi.fn();
    render(
      <TopNavigationBar
        {...makeProps({
          folderHistory: [{ id: "f1", name: "Folder A" }],
          currentFolderName: "current",
          onBreadcrumbClick,
        })}
      />,
    );
    const el = getBreadcrumb();
    fireEvent.pointerDown(el, { clientX: 100, pointerId: 2 });
    fireEvent.pointerUp(el, { clientX: 100, pointerId: 2 });
    expect(el.scrollLeft).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: "Folder A" }));
    expect(onBreadcrumbClick).toHaveBeenCalledWith("f1", "Folder A", 0);
  });
});

describe("TopNavigationBar breadcrumb grab cursor", () => {
  afterEach(() => {
    cleanup();
  });

  it("selection mode → container breadcrumb không render, không có cursor-grab", () => {
    stubScrollWidth(SCROLL_WIDTH_PX);
    render(
      <TopNavigationBar
        {...makeProps({
          isSelectionMode: true,
          selectedCount: 2,
          folderHistory: LONG_HISTORY,
          currentFolderName: "current",
        })}
      />,
    );
    expect(document.querySelector(".hide-scrollbar")).toBeNull();
    expect(screen.queryByText("current")).toBeNull();
  });

  it("container cuộn có cursor-grab + active:cursor-grabbing", () => {
    render(
      <TopNavigationBar
        {...makeProps({
          folderHistory: LONG_HISTORY,
          currentFolderName: "current",
        })}
      />,
    );
    const el = getBreadcrumb();
    expect(el.className).toContain("cursor-grab");
    expect(el.className).toContain("active:cursor-grabbing");
  });

  it("không ghi đè cursor của nút crumb (nút vẫn bấm được)", () => {
    render(
      <TopNavigationBar
        {...makeProps({
          folderHistory: [{ id: "f1", name: "Folder A" }],
          currentFolderName: "current",
        })}
      />,
    );
    const crumb = screen.getByRole("button", { name: "Folder A" });
    expect(crumb.className).not.toContain("cursor-grab");
    expect(crumb.className).not.toContain("cursor-grabbing");
  });
});

describe("TopNavigationBar breadcrumb auto-scroll to end on folder change", () => {
  afterEach(() => {
    cleanup();
    restoreScrollWidth();
  });

  it("mount lần đầu với lịch sử dài → cuộn về cuối (scrollLeft = scrollWidth)", () => {
    stubScrollWidth(SCROLL_WIDTH_PX);
    render(
      <TopNavigationBar
        {...makeProps({
          folderHistory: LONG_HISTORY,
          currentFolderName: "current",
        })}
      />,
    );
    expect(getBreadcrumb().scrollLeft).toBe(SCROLL_WIDTH_PX);
  });

  it("đi vào folder mới (history dài thêm) → cuộn về cuối", () => {
    stubScrollWidth(SCROLL_WIDTH_PX);
    const { rerender } = render(
      <TopNavigationBar
        {...makeProps({
          folderHistory: LONG_HISTORY.slice(0, 3),
          currentFolderName: "Folder 3",
        })}
      />,
    );
    const el = getBreadcrumb();
    el.scrollLeft = 0;

    rerender(
      <TopNavigationBar
        {...makeProps({
          folderHistory: LONG_HISTORY.slice(0, 4),
          currentFolderName: "Folder 4",
        })}
      />,
    );
    expect(el.scrollLeft).toBe(SCROLL_WIDTH_PX);
  });

  it("back ra folder cha (history ngắn lại, tên đổi) → cuộn về cuối", () => {
    stubScrollWidth(SCROLL_WIDTH_PX);
    const { rerender } = render(
      <TopNavigationBar
        {...makeProps({
          folderHistory: LONG_HISTORY.slice(0, 4),
          currentFolderName: "Folder 4",
        })}
      />,
    );
    const el = getBreadcrumb();
    el.scrollLeft = 0;

    rerender(
      <TopNavigationBar
        {...makeProps({
          folderHistory: LONG_HISTORY.slice(0, 3),
          currentFolderName: "Folder 3",
        })}
      />,
    );
    expect(el.scrollLeft).toBe(SCROLL_WIDTH_PX);
  });

  it("path không đổi (rerender y hệt) → KHÔNG can thiệp scrollLeft", () => {
    stubScrollWidth(SCROLL_WIDTH_PX);
    const history = LONG_HISTORY.slice(0, 3);
    const { rerender } = render(
      <TopNavigationBar
        {...makeProps({
          folderHistory: history,
          currentFolderName: "Folder 3",
        })}
      />,
    );
    const el = getBreadcrumb();
    el.scrollLeft = 42;

    rerender(
      <TopNavigationBar
        {...makeProps({
          folderHistory: history,
          currentFolderName: "Folder 3",
        })}
      />,
    );
    expect(el.scrollLeft).toBe(42);
  });

  it("nhảy ngang: cùng độ sâu + cùng tên folder, khác tổ tiên → vẫn cuộn về cuối", () => {
    stubScrollWidth(SCROLL_WIDTH_PX);
    const { rerender } = render(
      <TopNavigationBar
        {...makeProps({
          folderHistory: [{ id: "a", name: "Music" }],
          currentFolderName: "Music",
        })}
      />,
    );
    const el = getBreadcrumb();
    el.scrollLeft = 0;

    // /A/Music → /B/Music: same history length, same current name, different
    // ancestry. A length|name key is blind to this; the ids are not.
    rerender(
      <TopNavigationBar
        {...makeProps({
          folderHistory: [{ id: "b", name: "Music" }],
          currentFolderName: "Music",
        })}
      />,
    );
    expect(el.scrollLeft).toBe(SCROLL_WIDTH_PX);
  });

  it("drag đang chạy mà path không đổi → auto-scroll không phá drag", () => {
    stubScrollWidth(SCROLL_WIDTH_PX);
    const history = LONG_HISTORY.slice(0, 3);
    render(
      <TopNavigationBar
        {...makeProps({
          folderHistory: history,
          currentFolderName: "Folder 3",
        })}
      />,
    );
    const el = getBreadcrumb();
    el.setPointerCapture = vi.fn();
    el.scrollLeft = 0;
    fireEvent.pointerDown(el, { clientX: 100, pointerId: 1 });
    fireEvent.pointerMove(el, { clientX: 40, pointerId: 1 });
    expect(el.scrollLeft).toBe(60);
    fireEvent.pointerMove(el, { clientX: 30, pointerId: 1 });
    expect(el.scrollLeft).toBe(70);
  });
});

describe("useHorizontalScroll scrollToEndKey (hook contract)", () => {
  afterEach(() => {
    cleanup();
    restoreScrollWidth();
  });

  it("gọi useHorizontalScroll() không truyền gì vẫn chạy y hệt (options optional)", () => {
    function ZeroArgHarness() {
      const ref = useHorizontalScroll();
      return <div ref={ref} className="hide-scrollbar" />;
    }
    render(<ZeroArgHarness />);
    const el = getBreadcrumb();
    el.dispatchEvent(
      new WheelEvent("wheel", { deltaY: 65, deltaX: 0, cancelable: true }),
    );
    expect(el.scrollLeft).toBe(65);
  });

  it("options là optional — gọi useHorizontalScroll(enabled) vẫn chạy", () => {
    render(<HookHarness enabled={true} />);
    const el = getBreadcrumb();
    el.dispatchEvent(
      new WheelEvent("wheel", { deltaY: 55, deltaX: 0, cancelable: true }),
    );
    expect(el.scrollLeft).toBe(55);
  });

  it("key đổi → cuộn về cuối; key giữ nguyên → không đụng scrollLeft", () => {
    stubScrollWidth(SCROLL_WIDTH_PX);
    const { rerender } = render(<HookHarness scrollToEndKey="a" />);
    const el = getBreadcrumb();
    expect(el.scrollLeft).toBe(SCROLL_WIDTH_PX);

    el.scrollLeft = 10;
    rerender(<HookHarness scrollToEndKey="a" />);
    expect(el.scrollLeft).toBe(10);

    rerender(<HookHarness scrollToEndKey="b" />);
    expect(el.scrollLeft).toBe(SCROLL_WIDTH_PX);
  });

  it("key so sánh bằng Object.is (object identity, không phải deep-equal)", () => {
    stubScrollWidth(SCROLL_WIDTH_PX);
    const first = [{ id: "a" }];
    const { rerender } = render(<HookHarness scrollToEndKey={first} />);
    const el = getBreadcrumb();
    el.scrollLeft = 7;

    // Same content, different identity → Object.is false → effect runs.
    rerender(<HookHarness scrollToEndKey={[{ id: "a" }]} />);
    expect(el.scrollLeft).toBe(SCROLL_WIDTH_PX);
  });

  it("enabled = false → KHÔNG cuộn, KHÔNG gắn listener", () => {
    stubScrollWidth(SCROLL_WIDTH_PX);
    render(<HookHarness enabled={false} scrollToEndKey="a" />);
    const el = getBreadcrumb();
    expect(el.scrollLeft).toBe(0);

    el.dispatchEvent(
      new WheelEvent("wheel", { deltaY: 30, deltaX: 0, cancelable: true }),
    );
    expect(el.scrollLeft).toBe(0);
  });

  it("enabled = false → key đổi cũng không cuộn", () => {
    stubScrollWidth(SCROLL_WIDTH_PX);
    const { rerender } = render(
      <HookHarness enabled={false} scrollToEndKey="a" />,
    );
    const el = getBreadcrumb();
    expect(el.scrollLeft).toBe(0);

    rerender(<HookHarness enabled={false} scrollToEndKey="b" />);
    expect(el.scrollLeft).toBe(0);
  });
});

describe("TopNavigationBar breadcrumb drag click suppression (shared hook)", () => {
  afterEach(() => {
    cleanup();
  });

  it("drag từ crumb rồi click kế tiếp KHÔNG gọi onBreadcrumbClick; click thuần vẫn gọi", () => {
    const onBreadcrumbClick = vi.fn();
    render(
      <TopNavigationBar
        {...makeProps({
          folderHistory: [{ id: "f1", name: "Folder A" }],
          currentFolderName: "current",
          onBreadcrumbClick,
        })}
      />,
    );
    const el = getBreadcrumb();
    el.setPointerCapture = vi.fn();
    const crumb = screen.getByRole("button", { name: "Folder A" });

    fireEvent.pointerDown(crumb, { clientX: 100, pointerId: 21, button: 0 });
    fireEvent.pointerMove(window, { clientX: 40, pointerId: 21 });
    expect(el.scrollLeft).toBe(60);
    fireEvent.pointerUp(window, { clientX: 40, pointerId: 21 });
    fireEvent.click(crumb);
    expect(onBreadcrumbClick).not.toHaveBeenCalled();

    fireEvent.pointerDown(crumb, { clientX: 50, pointerId: 22, button: 0 });
    fireEvent.pointerUp(crumb, { clientX: 50, pointerId: 22 });
    fireEvent.click(crumb);
    expect(onBreadcrumbClick).toHaveBeenCalledTimes(1);
    expect(onBreadcrumbClick).toHaveBeenCalledWith("f1", "Folder A", 0);
  });
});

// @vitest-environment jsdom
// UploadMenu: the popover behind the split button's arrow.
//
// It reuses the repo's menu recipe (`MENU_ITEM_BASE_CLASS` + `MoreMenuItem` +
// the `PANEL_BASE_CLASS` container), so a row here looks and behaves like every
// other menu row in the app. These tests pin the parts that are NOT the recipe:
// which rows exist, the count detail, the empty-queue state and the keyboard.
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { UploadMenu } from "./UploadMenu";
import en from "../../../locales/en/translation.json";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => {
      let acc: unknown = en;
      for (const part of key.split(".")) {
        if (typeof acc !== "object" || acc === null) return key;
        acc = (acc as Record<string, unknown>)[part];
      }
      if (typeof acc !== "string") return key;
      return acc.replace(/\{\{(\w+)\}\}/g, (_m, name: string) => {
        const value = options?.[name];
        return typeof value === "string" || typeof value === "number"
          ? String(value)
          : "";
      });
    },
  }),
}));

interface HarnessProps {
  hasJobs?: boolean;
  activeCount?: number;
  failedCount?: number;
  onPickFiles?: () => void;
  onPickFolder?: () => void;
  onOpenProgress?: () => void;
  onClose?: () => void;
}

/** The menu is always rendered under a trigger; the harness supplies it so the
 *  "focus returns to the trigger" contract can be asserted. */
function Harness({
  hasJobs = true,
  activeCount = 2,
  failedCount = 1,
  onPickFiles = () => undefined,
  onPickFolder = () => undefined,
  onOpenProgress = () => undefined,
  onClose = () => undefined,
}: HarnessProps) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  return (
    <div>
      <button type="button" ref={triggerRef} data-testid="harness-trigger">
        trigger
      </button>
      <UploadMenu
        triggerRef={triggerRef}
        hasJobs={hasJobs}
        activeCount={activeCount}
        failedCount={failedCount}
        onPickFiles={onPickFiles}
        onPickFolder={onPickFolder}
        onOpenProgress={onOpenProgress}
        onClose={onClose}
      />
    </div>
  );
}

afterEach(() => {
  cleanup();
});

describe("UploadMenu", () => {
  it("is a role=menu with three menuitems in upload-then-status order", () => {
    render(<Harness />);

    expect(screen.getByRole("menu")).toBeTruthy();
    const items = screen.getAllByRole("menuitem");
    expect(items).toHaveLength(3);
    expect(items[0]?.textContent).toBe("Upload files");
    expect(items[1]?.textContent).toBe("Upload folder");
    expect(items[2]?.textContent).toContain("View upload progress");
    expect(screen.getByRole("separator")).toBeTruthy();
  });

  it("starts the folder picker from its own row, not the file picker", () => {
    const onPickFiles = vi.fn();
    const onPickFolder = vi.fn();
    const onClose = vi.fn();
    render(
      <Harness
        onPickFiles={onPickFiles}
        onPickFolder={onPickFolder}
        onClose={onClose}
      />,
    );

    fireEvent.click(screen.getByRole("menuitem", { name: "Upload folder" }));

    expect(onPickFolder).toHaveBeenCalledTimes(1);
    expect(onPickFiles).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("shows the live counts inline, not as colour only", () => {
    render(<Harness activeCount={2} failedCount={1} />);
    const progress = screen.getAllByRole("menuitem")[2];
    expect(progress?.textContent).toContain("2 uploading · 1 failed");
  });

  it("omits the count detail when there is no job at all", () => {
    render(<Harness hasJobs={false} activeCount={0} failedCount={0} />);
    const progress = screen.getAllByRole("menuitem")[2];
    expect(progress?.textContent).toBe("View upload progress");
  });

  it("keeps the progress row announceable but inert with an empty queue", () => {
    const onOpenProgress = vi.fn();
    render(
      <Harness
        hasJobs={false}
        activeCount={0}
        failedCount={0}
        onOpenProgress={onOpenProgress}
      />,
    );

    const progress = screen.getAllByRole("menuitem")[2];
    expect(progress?.getAttribute("aria-disabled")).toBe("true");
    if (progress) fireEvent.click(progress);
    expect(onOpenProgress).not.toHaveBeenCalled();
  });

  it("moves focus with ArrowDown/ArrowUp, wrapping at both ends", () => {
    render(<Harness />);
    const [files, folder, progress] = screen.getAllByRole("menuitem");
    const menu = screen.getByRole("menu");

    // APG: opening a menu puts focus on its first item.
    expect(document.activeElement).toBe(files);

    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(folder);

    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(progress);

    // Third row -> wraps back to the first one.
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(files);

    fireEvent.keyDown(menu, { key: "ArrowUp" });
    expect(document.activeElement).toBe(progress);

    // Second row reached upwards, so the two upload actions are one run.
    fireEvent.keyDown(menu, { key: "ArrowUp" });
    expect(document.activeElement).toBe(folder);

    fireEvent.keyDown(menu, { key: "Home" });
    expect(document.activeElement).toBe(files);

    fireEvent.keyDown(menu, { key: "End" });
    expect(document.activeElement).toBe(progress);
  });

  it("closes on Escape and hands focus back to the trigger", () => {
    const onClose = vi.fn();
    render(<Harness onClose={onClose} />);

    fireEvent.keyDown(document, { key: "Escape" });

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(screen.getByTestId("harness-trigger"));
  });

  it("closes on Tab (focus is leaving the menu)", () => {
    const onClose = vi.fn();
    render(<Harness onClose={onClose} />);

    fireEvent.keyDown(screen.getByRole("menu"), { key: "Tab" });

    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

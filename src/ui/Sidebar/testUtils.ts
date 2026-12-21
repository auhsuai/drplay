import { screen } from "@testing-library/react";
import { expect } from "vitest";
import type { SidebarProps } from "./Sidebar";
import type { DriveStorageQuota } from "../../utils/driveApi";

export const GB = 1024 * 1024 * 1024;

export function makeQuota(over: Partial<DriveStorageQuota> = {}): DriveStorageQuota {
  return {
    limit: 15 * GB,
    usage: 2.4 * GB,
    usageInDrive: 2 * GB,
    usageInDriveTrash: 0.1 * GB,
    ...over,
  };
}

export function baseProps(over: Partial<SidebarProps> = {}): SidebarProps {
  return {
    activeTab: "Home",
    onTabChange: () => {},
    isSidebarOpen: true,
    onToggleSidebar: () => {},
    token: "tok-1",
    ...over,
  };
}

// Color state lives on the <p> inside the fixed-height text wrapper (the
// wrapper div only handles the expand/collapse fade+slide, not colors). The
// limited case wraps the numbers in two <span>s ? usage (colored by state)
// and limit (always gray); the unlimited case keeps a single plain <p>.
export function quotaTextClass(): string {
  const el = screen.getByTestId("storage-quota-text").querySelector("p");
  if (!el) throw new Error("storage-quota-text <p> not found");
  const usage = el.querySelector('[data-testid="storage-quota-usage"]');
  return (usage ?? el).className;
}

export function quotaLimitTextClass(): string {
  const el = screen.getByTestId("storage-quota-text").querySelector("p");
  const limit = el?.querySelector('[data-testid="storage-quota-limit"]');
  if (!limit) throw new Error("storage-quota-limit <span> not found");
  return limit.className;
}

export function quotaTextContent(): string | null {
  return (
    screen.getByTestId("storage-quota-text").querySelector("p")?.textContent ??
    null
  );
}

// "X GB / Y GB" now spans two <span>s, so the string is matched against the
// <p>'s textContent (getNodeText only sees direct text-node children).
export async function findQuotaText(expected: string) {
  const textEl = await screen.findByTestId("storage-quota-text");
  const p = textEl.querySelector("p");
  if (!p) throw new Error("storage-quota-text <p> not found");
  expect(p.textContent).toBe(expected);
}

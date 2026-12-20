import { render, screen, within } from "@testing-library/react";
import { createElement } from "react";
import type { ComponentProps } from "react";
import { expect, vi } from "vitest";
import { AccountConnectionsSection } from "./AccountConnectionsSection";
import { useAuthStore } from "../../../store/authStore";
import en from "../../../locales/en/translation.json";

export const testTelegramProfile = {
  id: 42,
  firstName: "An",
  lastName: "Nguyen",
  fullName: "An Nguyen",
  username: "an",
  avatarDataUrl: null as string | null,
};

export type SectionProps = ComponentProps<typeof AccountConnectionsSection>;

export const googleProfile = {
  name: "Google User",
  email: "g@example.com",
  picture: "",
};

export function resetStore(
  overrides: Partial<{
    googleConnected: boolean;
    googleProfile: typeof googleProfile | null;
    telegramAvailable: boolean;
    telegramConnected: boolean;
    telegramProfile: typeof testTelegramProfile | null;
    activeAccountId: string | null;
  }> = {},
): void {
  useAuthStore.setState({
    isLoggedIn: false,
    isAuthHydrated: false,
    accessToken: null,
    userProfile: null,
    googleConnected: false,
    googleProfile: null,
    telegramAvailable: false,
    telegramConnected: false,
    telegramProfile: null,
    primaryProvider: null,
    activeAccountId: null,
    ...overrides,
  });
}

export function renderSection(overrides: Partial<SectionProps> = {}) {
  const props: SectionProps = {
    onConnectGoogle: vi.fn(() => Promise.resolve({ access_token: "tok" })),
    onConnectTelegramSuccess: vi.fn(),
    onDisconnectGoogle: vi.fn(() => Promise.resolve()),
    onDisconnectTelegram: vi.fn(() => Promise.resolve()),
    onSwitchActiveAccount: vi.fn(() => true),
    ...overrides,
  };
  render(createElement(AccountConnectionsSection, props));
  return props;
}

export function googleRow(): HTMLElement {
  return screen.getByTestId("account-row-google");
}

export function telegramRow(): HTMLElement {
  return screen.getByTestId("account-row-telegram");
}

export function expectNoStatusText(row: HTMLElement): void {
  expect(within(row).queryByText(/^(not )?connected$/i)).toBeNull();
}

export function expectNotConnectedStatus(row: HTMLElement, title: string): void {
  const titleNode = within(row).getByText(title);
  const statusNode = within(row).getByText(
    en.settings.account.status_not_connected,
  );
  expect(statusNode.textContent).toBe("Not connected");
  expect(titleNode.parentElement).toBe(statusNode.parentElement);
  expect(within(row).queryByText(/^Connected$/)).toBeNull();
}

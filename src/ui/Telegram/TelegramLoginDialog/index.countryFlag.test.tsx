// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen } from "@testing-library/react";
import { cancelTelegramLogin, checkTelegramPassword, requestTelegramCode, resendTelegramCode, signInTelegram } from "../../../utils/telegram";
import en from "../../../locales/en/translation.json";
import { renderDialog } from "./testUtils";

vi.mock("../../../utils/telegram", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../utils/telegram")>();
  return {
    ...actual,
    requestTelegramCode: vi.fn(),
    resendTelegramCode: vi.fn(),
    signInTelegram: vi.fn(),
    checkTelegramPassword: vi.fn(),
    cancelTelegramLogin: vi.fn(),
  };
});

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
      t: (key: string, options?: unknown) => {
        const raw = resolveKey(key) ?? key;
        if (options && typeof options === "object") {
          return raw.replace(/\{\{(\w+)\}\}/g, (_, name: string) => {
            const value = (options as Record<string, unknown>)[name];
            return typeof value === "string" || typeof value === "number"
              ? String(value)
              : "";
          });
        }
        return raw;
      },
    }),
  };
});

const requestCodeMock = vi.mocked(requestTelegramCode);
const resendCodeMock = vi.mocked(resendTelegramCode);
const signInMock = vi.mocked(signInTelegram);
const checkPasswordMock = vi.mocked(checkTelegramPassword);
const cancelMock = vi.mocked(cancelTelegramLogin);

describe("TelegramLoginDialog ? countryFlag", () => {
  beforeEach(() => {
    requestCodeMock.mockReset();
    resendCodeMock.mockReset();
    signInMock.mockReset();
    checkPasswordMock.mockReset();
    cancelMock.mockReset();
    cancelMock.mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("shows the Vietnam flag inside the country-code input for the default +84", () => {
    renderDialog();
    const country = screen.getByLabelText("Country code");
    const flag = screen.getByTestId("telegram-country-flag");
    expect(flag).toHaveAttribute("data-country", "VN");
    expect(flag).toHaveAttribute("aria-hidden", "true");
    expect(flag.className).toContain("w-5");
    expect(flag.className).toContain("h-[15px]");
    expect(flag.className).toContain("right-4");
    expect(flag.className).toContain("top-1/2");
    expect(flag.className).toContain("-translate-y-1/2");
    expect(country.className).toContain("pr-11");
    expect(country.className).toContain("px-4");
    expect(country.parentElement).toContainElement(flag);
    expect(country.parentElement?.className).toContain("relative");
    const phone = screen.getByLabelText("Phone number");
    expect(phone.parentElement).not.toContainElement(flag);
    const flagImage = screen.getByTestId("telegram-country-flag-image");
    expect(flagImage.className).toContain("fi-vn");
    expect(flagImage.className).toContain("block");
    expect(flagImage.className).toContain("h-full");
    expect(flagImage.className).toContain("w-full");
    expect(flagImage.className).toContain("rounded-[2px]");
    expect(flagImage.className).toContain("bg-contain");
    expect(flagImage.className).toContain("bg-center");
    expect(flagImage.className).toContain("bg-no-repeat");
    for (const element of [flag, flagImage]) {
      const classes = element.className.split(/\s+/);
      expect(
        classes.some(
          (name) =>
            /^(border|outline|ring|shadow)(-|$)/.test(name) ||
            /^(dark:)?(border|ring|shadow)/.test(name),
        ),
      ).toBe(false);
    }
    expect(flag.querySelector("img")).toBeNull();
    expect(flag.querySelector("svg")).toBeNull();
    expect(screen.queryByTestId("telegram-country-flag-fallback")).toBeNull();
  });

  it("swaps the flag live as the country code changes", () => {
    renderDialog();
    const country = screen.getByLabelText("Country code");
    const flag = screen.getByTestId("telegram-country-flag");

    fireEvent.change(country, { target: { value: "+81" } });
    expect(flag).toHaveAttribute("data-country", "JP");

    fireEvent.change(country, { target: { value: "+1" } });
    expect(flag).toHaveAttribute("data-country", "US");

    fireEvent.change(country, { target: { value: "+1242" } });
    expect(flag).toHaveAttribute("data-country", "BS");

    fireEvent.change(country, { target: { value: "+44" } });
    expect(flag).toHaveAttribute("data-country", "GB");

    fireEvent.change(country, { target: { value: "+61" } });
    expect(flag).toHaveAttribute("data-country", "AU");

    fireEvent.change(country, { target: { value: " + 8 4 " } });
    expect(flag).toHaveAttribute("data-country", "VN");
  });

  it("shows the neutral globe fallback for unknown or incomplete codes without changing the flag slot", () => {
    renderDialog();
    const country = screen.getByLabelText("Country code");
    const flag = screen.getByTestId("telegram-country-flag");
    const slotClass = flag.className;
    const countryClass = country.className;
    expect(flag.className).toContain("w-5");
    expect(flag.className).toContain("h-[15px]");
    expect(flag.className).toContain("right-4");
    expect(country.parentElement).toContainElement(flag);

    fireEvent.change(country, { target: { value: "+8" } });
    expect(flag).not.toHaveAttribute("data-country");
    expect(
      screen.getByTestId("telegram-country-flag-fallback"),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("telegram-country-flag-image")).toBeNull();
    expect(flag.className).toBe(slotClass);
    expect(country.className).toBe(countryClass);
    expect(flag.querySelector("svg")).not.toBeNull();

    fireEvent.change(country, { target: { value: "+999" } });
    expect(flag).not.toHaveAttribute("data-country");
    expect(
      screen.getByTestId("telegram-country-flag-fallback"),
    ).toBeInTheDocument();
    expect(flag.className).toBe(slotClass);

    fireEvent.change(country, { target: { value: "+" } });
    expect(flag).not.toHaveAttribute("data-country");
    expect(
      screen.getByTestId("telegram-country-flag-fallback"),
    ).toBeInTheDocument();
    expect(flag.className).toBe(slotClass);

    fireEvent.change(country, { target: { value: "+84" } });
    expect(flag).toHaveAttribute("data-country", "VN");
    expect(flag.className).toBe(slotClass);
    expect(country.className).toBe(countryClass);
    expect(screen.queryByTestId("telegram-country-flag-fallback")).toBeNull();
  });
});

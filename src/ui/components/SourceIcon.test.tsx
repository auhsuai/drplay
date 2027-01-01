// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { SourceIcon } from "./SourceIcon";

afterEach(() => {
  cleanup();
});

describe("SourceIcon category and source artwork", () => {
  it("renders the category icon for each source category", () => {
    const google = render(<SourceIcon category="google" />);
    expect(
      google.container.querySelector('[data-source="google"]'),
    ).not.toBeNull();
    expect(
      google.container.querySelector('svg path[fill="#4285F4"]'),
    ).not.toBeNull();
    cleanup();

    const telegram = render(<SourceIcon category="telegram" />);
    expect(telegram.container.querySelector(".lucide-send")).not.toBeNull();
    cleanup();

    const link = render(<SourceIcon category="link" />);
    expect(link.container.querySelector(".lucide-link")).not.toBeNull();
    cleanup();

    const sports = render(<SourceIcon category="sports" />);
    expect(sports.container.querySelector(".lucide-football")).not.toBeNull();
  });

  it("keeps the existing source artwork, including Users for shared", () => {
    const shared = render(<SourceIcon source="shared" />);
    expect(
      shared.container.querySelector('[data-source="shared"]'),
    ).not.toBeNull();
    expect(shared.container.querySelector(".lucide-users")).not.toBeNull();
    expect(shared.container.querySelector(".lucide-link")).toBeNull();
    cleanup();

    const hhpanda = render(<SourceIcon source="hhpanda" />);
    expect(hhpanda.container.querySelector(".lucide-link")).not.toBeNull();
    cleanup();

    const sports = render(<SourceIcon source="sports" />);
    expect(sports.container.querySelector(".lucide-football")).not.toBeNull();
  });
});

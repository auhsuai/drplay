// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import { useSearchSources } from "./useSearchSources";
import {
  SEARCH_SOURCES_CHANGED_EVENT,
  SEARCH_SOURCES_KEY,
  readSearchSources,
  writeSearchSources,
} from "../utils/searchSources";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe("useSearchSources", () => {
  it("reads the persisted sources on mount", () => {
    writeSearchSources({ web: false, drive: true, telegram: false });
    const { result } = renderHook(() => useSearchSources());
    expect(result.current[0]).toEqual({
      web: false,
      drive: true,
      telegram: false,
    });
  });

  it("updates in place on a same-window write and persists it", () => {
    const { result } = renderHook(() => useSearchSources());
    expect(result.current[0]).toEqual({
      web: true,
      drive: false,
      telegram: false,
    });

    act(() => {
      result.current[1]({ web: false, drive: true, telegram: true });
    });

    expect(result.current[0]).toEqual({
      web: false,
      drive: true,
      telegram: true,
    });
    expect(readSearchSources()).toEqual({
      web: false,
      drive: true,
      telegram: true,
    });
    expect(JSON.parse(localStorage.getItem(SEARCH_SOURCES_KEY) ?? "")).toEqual({
      version: 1,
      web: false,
      drive: true,
      telegram: true,
    });
  });

  it("updates other subscribers on the same-window event", () => {
    const { result } = renderHook(() => useSearchSources());
    act(() => {
      writeSearchSources({ web: false, drive: false, telegram: true });
    });
    expect(result.current[0]).toEqual({
      web: false,
      drive: false,
      telegram: true,
    });
  });

  it("follows a cross-window storage event for its own key", () => {
    const { result } = renderHook(() => useSearchSources());
    expect(result.current[0]).toEqual({
      web: true,
      drive: false,
      telegram: false,
    });

    act(() => {
      localStorage.setItem(
        SEARCH_SOURCES_KEY,
        JSON.stringify({
          version: 1,
          web: true,
          drive: true,
          telegram: false,
        }),
      );
      window.dispatchEvent(
        new StorageEvent("storage", { key: SEARCH_SOURCES_KEY }),
      );
    });

    expect(result.current[0]).toEqual({
      web: true,
      drive: true,
      telegram: false,
    });
  });

  it("ignores unrelated storage events", () => {
    const { result } = renderHook(() => useSearchSources());
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", { key: "drplay_language" }),
      );
      window.dispatchEvent(new Event(SEARCH_SOURCES_CHANGED_EVENT));
    });
    expect(result.current[0]).toEqual({
      web: true,
      drive: false,
      telegram: false,
    });
  });
});

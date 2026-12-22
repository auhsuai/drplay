// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import { useDisplayFilterQuery } from "./useDisplayFilter";
import {
  DISPLAY_FILTER_CHANGED_EVENT,
  DISPLAY_FILTER_KEY,
  readDisplayFilterQuery,
  writeDisplayFilterQuery,
} from "../utils/displayFilter";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe("useDisplayFilterQuery", () => {
  it("reads the persisted query on mount", () => {
    writeDisplayFilterQuery("type:flac");
    const { result } = renderHook(() => useDisplayFilterQuery());
    expect(result.current[0]).toBe("type:flac");
  });

  it("updates in place on a same-window write and persists it", () => {
    const { result } = renderHook(() => useDisplayFilterQuery());
    expect(result.current[0]).toBe("");

    act(() => {
      result.current[1]("size:>1gb");
    });

    expect(result.current[0]).toBe("size:>1gb");
    expect(readDisplayFilterQuery()).toBe("size:>1gb");
    expect(JSON.parse(localStorage.getItem(DISPLAY_FILTER_KEY) ?? "")).toEqual({
      version: 1,
      query: "size:>1gb",
    });
  });

  it("follows a cross-window storage event for its own key", () => {
    const { result } = renderHook(() => useDisplayFilterQuery());
    expect(result.current[0]).toBe("");

    act(() => {
      localStorage.setItem(
        DISPLAY_FILTER_KEY,
        JSON.stringify({ version: 1, query: "watched:true" }),
      );
      window.dispatchEvent(
        new StorageEvent("storage", { key: DISPLAY_FILTER_KEY }),
      );
    });

    expect(result.current[0]).toBe("watched:true");
  });

  it("ignores unrelated storage events", () => {
    const { result } = renderHook(() => useDisplayFilterQuery());
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", { key: "drplay_language" }),
      );
      window.dispatchEvent(new Event(DISPLAY_FILTER_CHANGED_EVENT));
    });
    expect(result.current[0]).toBe("");
  });
});

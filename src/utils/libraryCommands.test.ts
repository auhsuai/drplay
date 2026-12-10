import { afterEach, describe, expect, it, vi } from "vitest";
import {
  requestLibraryCommand,
  resetLibraryCommandsForTests,
  subscribeLibraryCommands,
} from "./libraryCommands";

afterEach(() => {
  // The bus is module state: one test's subscriber must never receive the next
  // test's request.
  resetLibraryCommandsForTests();
});

describe("libraryCommands bus", () => {
  it("delivers the requested command to a subscriber", () => {
    const listener = vi.fn();
    subscribeLibraryCommands(listener);

    requestLibraryCommand("newFolder");

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith("newFolder");
  });

  it("carries the page direction through unchanged", () => {
    const received: string[] = [];
    subscribeLibraryCommands((command) => {
      received.push(command);
    });

    requestLibraryCommand("pagePrev");
    requestLibraryCommand("pageNext");

    expect(received).toEqual(["pagePrev", "pageNext"]);
  });

  it("stops delivering after unsubscribe", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeLibraryCommands(listener);

    unsubscribe();
    requestLibraryCommand("pageNext");

    expect(listener).not.toHaveBeenCalled();
  });

  it("is a no-op, not a throw, when nothing is listening", () => {
    expect(() => {
      requestLibraryCommand("newFolder");
    }).not.toThrow();
  });

  it("delivers to every listener (one per mounted surface)", () => {
    const first = vi.fn();
    const second = vi.fn();
    subscribeLibraryCommands(first);
    subscribeLibraryCommands(second);

    requestLibraryCommand("pagePrev");

    expect(first).toHaveBeenCalledWith("pagePrev");
    expect(second).toHaveBeenCalledWith("pagePrev");
  });

  it("survives a listener that unsubscribes while running", () => {
    const stillThere = vi.fn();
    const unsubscribeSelf = subscribeLibraryCommands(() => {
      unsubscribeSelf();
    });
    subscribeLibraryCommands(stillThere);

    // Iterating a copy is what keeps the second listener reachable even though
    // the first one removed itself mid-dispatch.
    expect(() => {
      requestLibraryCommand("newFolder");
    }).not.toThrow();
    expect(stillThere).toHaveBeenCalledTimes(1);

    requestLibraryCommand("newFolder");
    expect(stillThere).toHaveBeenCalledTimes(2);
  });
});

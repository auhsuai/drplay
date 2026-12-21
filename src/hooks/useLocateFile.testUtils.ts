import { act } from "@testing-library/react";

export const TOKEN = "tok-123";

export const CURRENT = "folder-current";

export const FAKE_TIMERS_TOFAKE = [
  "setTimeout",
  "clearTimeout",
  "setInterval",
  "clearInterval",
  "Date",
] as const;

export function fireLocate(detail: unknown) {
  window.dispatchEvent(new CustomEvent("locate-file", { detail }));
}

export async function flushAsyncWork() {
  for (let i = 0; i < 30; i += 1) {
    await Promise.resolve();
  }
}

export async function locateAndWait(detail: unknown) {
  await act(async () => {
    fireLocate(detail);
    await flushAsyncWork();
  });
}

export function apiResp(body: unknown, ok = true): Response {
  return {
    ok,
    json: () => Promise.resolve(body),
  } as unknown as Response;
}

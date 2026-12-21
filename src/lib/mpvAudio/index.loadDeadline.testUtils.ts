import { vi } from "vitest";
import { PROXY_PORT, tauriListeners, type TauriHandler } from "./index.testUtils";

export function createLoadDeadlineMocks() {
  return { invoke: vi.fn(), listen: vi.fn() };
}

export type LoadDeadlineTauriMocks = ReturnType<typeof createLoadDeadlineMocks>;

export function attachMocks(tauriMocks: LoadDeadlineTauriMocks): void {
  tauriMocks.invoke.mockImplementation((command: string) =>
    command === "stream_proxy_start"
      ? Promise.resolve({ port: PROXY_PORT, capability: "test-capability" })
      : Promise.resolve(undefined),
  );
  tauriMocks.listen.mockImplementation(
    (name: string, handler: TauriHandler): Promise<() => void> => {
      const list = tauriListeners.get(name) ?? [];
      list.push(handler);
      tauriListeners.set(name, list);
      return Promise.resolve(() => {
        tauriListeners.set(
          name,
          (tauriListeners.get(name) ?? []).filter((h) => h !== handler),
        );
      });
    },
  );
}

export function commandNames(tauriMocks: LoadDeadlineTauriMocks): string[] {
  return (tauriMocks.invoke.mock.calls as unknown as Array<[string]>).map(
    (call) => call[0],
  );
}

export function mpvCommands(tauriMocks: LoadDeadlineTauriMocks): string[][] {
  return (
    tauriMocks.invoke.mock.calls as unknown as Array<
      [string, Record<string, unknown>]
    >
  )
    .filter((call) => call[0] === "mpv_command")
    .map((call) => call[1]["cmd"] as string[]);
}

export interface SwapGate {
  promise: Promise<void>;
  resolve: () => void;
}

export function swapGate(): SwapGate {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

export async function flushMicrotasks(times = 50): Promise<void> {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

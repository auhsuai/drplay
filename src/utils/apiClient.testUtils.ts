// Bounds an await so a permanently-pending promise (e.g. a caller that the
// code under test forgot to wake on abort) fails FAST with a named error
// instead of eating the whole 15s vitest timeout. Losing races are absorbed
// by Promise.race internals ? no unhandled rejection.
export function withPendingGuard<T>(promise: Promise<T>, ms = 1_500): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      setTimeout(() => {
        reject(new Error(`still pending after ${String(ms)}ms`));
      }, ms);
    }),
  ]);
}

// Command-aware invoke mock: maps each Tauri command name to a value or
// handler. Always returns a promise (like the real invoke) so withTimeout
// receives a thenable; unknown commands reject loudly to surface typos.
export type InvokeHandler = (args?: Record<string, unknown>) => unknown;
export type CommandHandlers = Record<string, unknown>;

export function makeStorage(): Storage {
  let s: Record<string, string> = {};
  return {
    getItem: (k: string) => (k in s ? (s[k] ?? null) : null),
    setItem: (k: string, v: string) => {
      s[k] = v;
    },
    removeItem: (k: string) => {
      s = Object.fromEntries(Object.entries(s).filter(([key]) => key !== k));
    },
    clear: () => {
      s = {};
    },
    key: () => null,
    get length() {
      return Object.keys(s).length;
    },
  };
}

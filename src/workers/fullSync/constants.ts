export const LOG_MODULE = "proSync/full-sync";

// The pass walks three INDEPENDENT listing chains (folders / audio / video) in
// parallel, one page at a time each. Drive quota is not the constraint: one
// files.list page costs 100 units against a 325,000/min budget, so three
// concurrent chains are a rounding error. The real cost is per page — one
// network round trip plus one local Dexie write — so the pool exists to keep
// the number of simultaneous requests bounded (today: one slot per chain) while
// each chain still pages strictly sequentially, which is what makes a per-chain
// cursor a valid resume point.
export const MAX_CONCURRENT_CHAINS = 3;

// A page token Drive no longer accepts is a 4xx, but three 4xx classes are NOT
// "this cursor is stale":
// - 401 is the token-refresh path (fetchDriveWithAuthRetry owns it; it returns
//   the 401 only after the refresh budget is spent),
// - 403 and 429 are rate-limit/permission verdicts that fetchDrive already
//   retried by policy (bounded), so restarting would silently turn a throttled
//   or forbidden account into a full re-listing.
// Any OTHER 4xx (400, 404, 405, 410, ...) on a token RESTORED FROM A CHECKPOINT
// means the stored cursor expired, and only then may the chain restart once.
export const NON_RESTARTABLE_CLIENT_STATUSES: ReadonlySet<number> = new Set([
  401, 403, 429,
]);

// How many `files.get` confirmations the completion sweep keeps in flight. The
// sweep is a one-time tail over a (usually tiny) candidate set; four keeps a
// large legacy mirror from stalling the worker without hammering Drive.
export const SWEEP_CONFIRM_CONCURRENCY = 4;

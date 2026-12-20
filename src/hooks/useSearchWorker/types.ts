import type { SearchHit } from "../../search/searchEngine";
import type {
  SearchWorkerRequest,
  SearchWorkerResponse,
} from "../../search/search.worker";

// A result is only ever exposed for the exact (identity, epoch) lifecycle that
// produced it. The epoch — not just the identity — is what stops a value-based
// identity from resurrecting old hits when the user returns to a previous
// query/scope.
export interface StoredResult {
  identity: string;
  epoch: number;
  hits: SearchHit[];
  /** Matches BEFORE the cap, when the frame reported it. Kept with the hits
   * so the SAME identity+epoch predicate decides whether it is visible. */
  totalMatches?: number;
  /** Cap bookkeeping from the answering frame. Absent = not truncated. */
  truncated?: boolean;
}

// Render-visible lifecycle outcome. `hits` alone cannot tell "request in
// flight" from "settled with zero hits" (both are []), so the VIEW needs an
// explicit status. Only terminal outcomes are stored (`success`/`error`):
// `idle` and `pending` are derived at render from the query and the exposure
// predicate, which is what makes a stale response structurally unable to end a
// newer request's pending state.
export type SearchStatus = "idle" | "pending" | "success" | "error";

export interface StoredSettlement {
  identity: string;
  epoch: number;
  status: "success" | "error";
}

// The lifecycle captured at dispatch time, so a response is bound to the
// request it answers instead of whatever identity happens to be current when
// the message lands.
export interface InFlightRequest {
  requestId: number;
  identity: string;
  epoch: number;
}

// Narrow transport between the hook and the search engine. Worker mode
// wraps a real Worker; inline mode runs the worker's own message handler
// in-process (vitest jsdom has no Worker), so both paths share ONE pipeline
// — no second, divergent implementation.
export interface SearchExecutor {
  post: (msg: SearchWorkerRequest) => void;
  onResponse: (listener: (r: SearchWorkerResponse) => void) => void;
  terminate: () => void;
}

# ADR — Full sync: resume + parallel listing

Date: 2026-12-11
Status: implemented (`ef8cbb3`, `465e12c`)

## Decision

A full sync no longer walks one `files.list` stream. It runs three independent,
resumable chains built from the existing query builders:

- `folders` — `trashed=false and mimeType='application/vnd.google-apps.folder'`
- `audio` / `video` — `trashed=false and mimeType!='<folder>' and (<ext clauses>)`

`getMediaListChains()` in `src/utils/audioQuery.ts` derives them from the same
`buildExtCondition`/false-positive data as `getMediaQuery()`, so the union of the
three chains is the old query's result set by construction. The only overlap is
a name carrying both an audio and a video extension (`mix.mp3.mp4`, Drive
`contains` is a substring match), resolved by the `[userEmail+id]` primary-key
`bulkPut` in `upsertFileRows` (idempotent; pinned by a test).

## Concurrency

`MAX_CONCURRENT_CHAINS = 3` — one slot per chain; each chain pages strictly
sequentially and `bulkPut`s every page, so the library is never buffered in RAM.
Quota was rejected as the constraint: one `files.list` page costs 100 units
against 325,000/min, so quota is a rounding error. The cap bounds latency,
open requests and concurrent local Dexie writers. `fetchDrive` still owns
429/5xx/403-rate-limit retry with bounded backoff + jitter (3 attempts), so a
rate-limited page is retried in place, never by restarting the chain.

## Checkpoint

Stored in the existing `db.syncState` table (no schema change):

- `fullSyncCheckpoint` → `{ version, passId, ownerEmail, startToken }`
- `fullSyncChain:<id>` → `{ version, passId, pageToken, pagesWritten,
  filesWritten, unclassifiableIds, idsTruncated }`

A chain cursor is written only after its page's rows were upserted. A crash
between "rows written" and "checkpoint written" replays at most one page
(idempotent), never loses one. Records from another account or another `passId`
are discarded; logout deletes the checkpoint (`logoutCleanup.ts`). The
checkpoint is cleared only after the pass completes and the delta cursor is
saved.

## Resume rules

- The pass `startToken` is pinned in the meta BEFORE the first page and reused
  on resume — never re-fetched. Fetching a fresh one would move the delta window
  past pages the resumed pass still has to read (missed deletions).
- A stored page token rejected with 400/404/410 restarts ONLY that chain from
  page 1 (explicit `invalid-page-token` warn). A 400/404/410 on a token the
  current pass produced stays a real failure.
- A delta cursor (`startPageToken`) is saved only when EVERY chain finished
  (then cleanup sweep, then `SYNC_COMPLETE`). Any unrecoverable chain failure
  yields exactly one `SYNC_ERROR`, saves no cursor and keeps the cursors for the
  next pass; other chains stop at the next page boundary and are not marked
  done.
- Unclassifiable ids are persisted per chain (cap 2000/chain) so a resumed pass
  still protects those rows from the cleanup sweep. If the cap overflowed, the
  sweep is skipped with an honest `sweep-skipped-id-truncated` warn instead of
  risking deletion of a real folder.

## Corrections after review (slice 3A)

- **`name contains` is prefix matching** per Google's search-terms doc, not
  substring. The queries are NOT changed: whether `.mp3` matches `bai hat.mp3`
  depends on undocumented tokenization and needs a real-Drive smoke test. A
  probe (`src/utils/driveQuery.probe.test.ts`, skipped without
  `DRPLAY_PROBE_ACCESS_TOKEN`) and its decision tree live in
  `docs/drive-query-prefix-smoke-test.md`; no query change until it runs.
- **Checkpoint cursor rejection**: any 4xx on a token restored from a
  checkpoint (except 401, 403, 429 — owned by the refresh/retry paths)
  restarts that chain from page 1 exactly ONCE; a second failure fails the pass.
  A 403 permission refusal never restarts (no retry either); 403 rate-limit and
  429 are backoff-retried by `fetchDrive` and then fail the pass.
- **Sweep is fail-closed and confirmed**: each page transaction stamps every
  written row with `seenPassId` (plain optional property, no index/migration;
  omitted writers preserve the stored stamp), and unclassifiable ids stamp
  their existing row with a keyed `update` in the same transaction. The sweep
  only considers non-folder rows of the account whose `seenPassId` is not the
  running pass, and deletes a candidate only after a `files.get` confirmation
  (5 units, max 4 in flight): 404 or a still-untrashed non-folder non-playable
  file deletes; anything else (folder, trashed, playable, missing field,
  non-ok, network error, parse error) keeps the row. `idsTruncated` still
  skips the sweep entirely.
- **Atomic page**: rows (with stamps), unclassifiable stamp updates and the
  chain cursor commit in ONE `db.transaction("rw", db.files, db.syncState)`.
  A page with nothing to write still commits the cursor; a failed cursor write
  rolls the page back. The transaction also re-reads the pass meta and aborts
  with `PassInvalidatedError` (silent stop) if it no longer names this
  pass/account.
- **`incompleteSearch`**: a page flagged by Drive commits its data but fails
  the pass — no sweep, no `startPageToken`, no `SYNC_COMPLETE`; the checkpoint
  is dropped so the next run re-lists from page 1. Pagination stops only on an
  empty `nextPageToken`, never on an empty `files` array.
- Measurements: a page's rows and cursor are all-or-nothing; the first pass
  after upgrade performs one confirmation `files.get` per legacy non-playable
  candidate.

## Lifecycle: logout abort, cross-tab lock, resume ordering (slice 3B)

- **Abort**: each pass owns an `AbortController`; its signal reaches every
  `fetchDrive` (merged with the 30s timeout, and the backoff `sleep` is
  cancellable), so a logout rejects the in-flight request instead of leaving it
  racing the wipe. `handleWorkerMessage` accepts `{type:"abort"}` without a
  token; a pass that is running acks `SYNC_ABORTED` from `runSync`'s finally,
  a worker with no pass acks immediately. `stopProSyncWorker()` is now async:
  post `abort`, wait up to 1000ms for the ack, then `terminate()`. Logout awaits
  it before deleting the token/checkpoint. An abort keeps the checkpoint (the
  next run resumes) and posts no terminal signal. Accepted race: a page already
  committing at abort time may land; it is account-scoped and the next sync
  reconciles it.
- **Cross-tab lock**: the worker runs a pass inside
  `navigator.locks.request("drplay-prosync:<ownerEmail>", {mode:"exclusive",
  ifAvailable:true})`. Lock held elsewhere → `SYNC_BUSY`, no request (the 60s
  poller retries). API missing → run with the same-tab `isBusy` guard and warn
  once; `request` throwing → warn and run (fail-safe). Note: the fallback lives
  in the worker, not `proSyncManager`; a runtime without Web Locks in the worker
  also lacks it on the main thread, so a main-thread fallback would not add
  cross-tab exclusion.
- **Resume before delta**: `startProSync` checks for a full-sync checkpoint
  first; only when there is none does it read `startPageToken` and delta. The
  resumed pass saves its own pinned `startToken` at the tail (replaying the
  delta window is idempotent).
- **Ownership between pages**: before each request the chain re-reads
  `fullSyncCheckpoint` directly (not `readCheckpointMeta`, which deletes other
  accounts' data) and stops silently on a `passId`/owner mismatch; the page
  transaction is the final gate.
- **Prefix-match probe**: `src/utils/driveQuery.probe.test.ts` (skipped without
  `DRPLAY_PROBE_ACCESS_TOKEN`) and
  `docs/drive-query-prefix-smoke-test.md`; never run in CI, no query change
  until its result is reviewed.

## Tests

- `src/workers/fullSync.resume.test.ts` — resume after a mid-chain failure
  (no re-fetch of the start token, no duplicate rows), stale checkpoint token
  fallback, audio/video overlap dedupe, multi-chain failure → one `SYNC_ERROR`,
  429 same-page retry, unclassifiable ids across a resume, cap overflow → sweep
  skipped, start-token save failure keeps the checkpoint.
- `src/workers/proSync.worker.test.ts` — full-sync mocks now route by `q`
  instead of call order; assertions keep their original intent.
- `src/workers/fullSyncSweep.test.ts` — confirmation verdicts (404, 5xx,
  network, playable, folder, trashed, nameless), account scoping, concurrency
  cap and no-network fast path.
- `src/workers/proSync.worker.test.ts` (slice 3B additions) — abort signal
  propagation, no write/terminal signal after abort, lock granted/held/throwing
  and the warn-once fallback; `proSyncManager.test.ts` pins the abort handshake
  (ack, timeout, delivery failure); `fullSync.resume.test.ts` pins
  resume-before-delta and reload/resume sweeping.
- `src/workers/fullSyncCheckpoint.test.ts`, `src/utils/audioQuery.test.ts` —
  checkpoint validation/roundtrip and chain-query partition.
- `src/db/fileRows.test.ts` — pass stamp written when provided and preserved
  when omitted, alongside the existing metadata preservation.

## Residual risks

1. `mimeType!=` is the first use of that operator in the repo. Checked against
   Google Drive's search-terms docs, not smoke-tested against a real Drive here
   (no credentials). A rejected operator fails loudly (SYNC_ERROR), not silently.
2. A chain query change between app versions during a partial pass is not
   fingerprinted. Drive normally rejects the old token (fallback path); if it
   accepts it, the next full sync converges.
3. No large-library load test yet; three concurrent Dexie transactions are
   covered only by the overlap unit test.

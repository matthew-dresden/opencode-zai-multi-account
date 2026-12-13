# Contract: the zai limiter (plugin-side enforcement)

**Provenance.** This document was reconstructed on 2026-12-08 against the
landed estate producer half (`brimcapitalgroup/opencode-config-mac-dev`,
`config/lib/settings/limits-render.mjs` and `docs/settings.md`, AzDO #3061)
after the original contract file was lost from a cleaned temp directory;
ratification by the repository owner is pending - the estate's producer
grammar is authoritative and unchanged. This file describes the plugin-side
half only (matthew-dresden/opencode-zai-multi-account, AzDO #3062): how the
document is read, validated, and enforced at runtime.

## The producer/consumer split

- **Producer (the estate)** renders and delivers the zai plugin's limits
  document (`zai-limits.json`). It owns the grammar; its parser
  (`parseZaiLimitsDocument`) is the grammar of record. The delivered
  document carries PROVIDER-scope caps; the estate's finer per-model
  ratified defaults (glm-5.3: 40, glm-5.3-flash: 50, glm-5.4: 30, AzDO
  #2984) render estate-side into the agents' fan-out rules, not into this
  document. The chain is verified end to end by the consumer's
  ratified-defaults and acquire-storm tests (AzDO #2984): the rendered
  caps arrive intact, and a parallel storm never exceeds the delivered
  cap.
- **Consumer (this plugin)** reads the document and enforces it at runtime.
  The plugin never writes the document and never edits declared caps.

## The grammar (closed, the estate producer's exactly)

- The document is JSON with a closed top level: exactly
  `{ "version": 1, "providers": { ... } }` - no other top-level keys.
- `providers` is a JSON object keyed by provider id; every id must start
  with `zai-max-` and match `^[a-z0-9][a-z0-9_-]*$`.
- Every entry is a JSON object carrying exactly one key,
  `max_concurrent_requests`, whose value is an integer from 1 to 256.
- Example (the estate's committed example document
  `config/limits/zai-limits.example.json`; content-identical - shown on one
  line here, while the estate's committed bytes are 2-space-indented with a
  trailing newline):

  ```json
  { "version": 1, "providers": { "zai-max-1": { "max_concurrent_requests": 16 } } }
  ```

## Path resolution

- `ZAI_LIMITS_FILE` (set and non-empty) names the document; otherwise the
  path is `<accounts dir>/zai-limits.json` (the same base dir as the pool
  files; `ZAI_ACCOUNTS_DIR` moves both). The knob is read lazily at every
  use (the house lazy-knob rule), so a retune applies without a restart.
- The loader stats the path on every load call; an mtime re-check
  short-circuits the read when the mtime is unchanged, the path is
  unchanged, and the load is not forced - so edits apply to new requests
  without a restart and the per-request re-check costs one stat.
- `release` performs the same one-stat cap re-read as `acquire` (inside a
  guarded read - see the enforcement semantics for what an unreadable cap
  does there).

## Refusals (grammar and readability)

- Refusals are `ConfigError`s (`zai-multi-account:`-attributed) with fixed
  texts. Document content is NEVER echoed - no key, no id, no value, no
  parser output; offending entries are named by their 0-based position in
  `Object.keys` order only. Every refusal names the path and ends with the
  remediation clause: "restore the document rendered by the estate's limits
  render".
- The fixed refusal texts:
  - not valid JSON: "the zai limits document is not valid JSON"
  - not an object: "the zai limits document is not a JSON object"
  - version: "the zai limits document must carry version 1"
  - unknown top-level key: "unknown top-level key (the document carries
    exactly version and providers)"
  - providers: "providers is missing or is not a JSON object of provider
    entries"
  - bad id: "a provider id must start with zai-max- and match
    ^[a-z0-9][a-z0-9_-]*$ (providers entry \<N\>)"
  - entry: "the entry of the provider at position \<N\> is not a JSON
    object"
  - unknown entry key: "unknown key in the entry of the provider at
    position \<N\> (the entry carries exactly max_concurrent_requests)"
  - cap: "the max_concurrent_requests cap of the provider at position
    \<N\> must be an integer from 1 to 256"
- A stat failure other than ENOENT, or any read failure, is
  present-but-unreadable: fail fast with a ConfigError naming the path and
  the errno code - never "missing or empty" wording.
- A parse/grammar failure (and an unreadable read) is never cached against
  the file mtime: the cached mtime drops to 0, so the next request
  re-attempts and re-throws.

## Severity ladder

| Document state | Behavior |
| --- | --- |
| missing (ENOENT) | the limiter is inactive: every provider uncapped, requests proceed; a loud one-time `limits_missing` log on the transition into missing, a silent fast path while it stays missing |
| present but fails grammar, or unreadable | ConfigError thrown (a) at setup - the plugin load FAILS (the estate declared caps; the plugin refuses to serve traffic uncapped when declared caps are unreadable) - and (b) at request time whenever the re-check hits it (the auth path throws; index.js logs `request_error` with `scope: "limits"` and rethrows) |
| valid | caps enforced |
| valid, no entry for a zai-max-* provider | that provider is uncapped (documented: the estate renders exactly the declared instances) |

## Enforcement semantics (ProviderLimiter)

- One `ProviderLimiter` per plugin setup; per-provider in-flight
  concurrency semaphores over the loaded caps.
- `acquire(providerID)` re-reads the cap on every call (a limits-file edit
  applies to new acquires) and resolves to a boolean: `true` when it TOOK a
  slot (a counted admission, or an admission of a queued waiter), `false`
  when the provider is uncapped (no entry, or missing document). An
  uncapped acquire counts nothing, so its response releases nothing.
- The queue is strictly FIFO. Every acquire first drains the queue under
  the fresh cap (admitting queued waiters in order while the provider is
  uncapped or inFlight is below the cap), then takes a free slot only
  while inFlight is BELOW the cap and nobody is queued; a new acquire never
  takes a slot ahead of a waiter. At the cap the waiter joins the queue
  (`limiter_hold` logged with providerID, cap, inFlight, queueLength,
  budgetMs) and waits on its promise. A cap raised while waiters are
  queued therefore releases them on the next release or the next acquire.
- Each waiter carries a deadline `setTimeout(ZAI_QUOTA_WAIT_MAX_MS)`
  (unref'd). On expiry the waiter is removed from the queue, `limiter_exhausted`
  is logged (providerID, cap, waited, budgetMs), and the waiter is rejected
  with a plugin-attributed error saying the provider is at its concurrency
  cap, the waited ms, the budget ms, and "refusing to bypass the provider
  cap". The budget is accounted SEPARATELY from quota holds: a fresh
  budget per limiter episode.
- `release(providerID)` re-reads the CURRENT cap, then:
  - inFlight above the cap (a lowered cap): the slot is freed and nobody is
    admitted (convergence toward the lowered cap);
  - otherwise, with a slot to give (inFlight > 0): the FIFO head receives a
    direct HANDOVER (inFlight unchanged, its timer cleared, `limiter_resume`
    logged with providerID and waited); with an empty queue the slot is
    freed;
  - then, still within the cap, the queue drains in FIFO order while the
    provider is uncapped or inFlight is below the cap (each admission
    counts a slot and logs `limiter_resume`).
  A release with no slot to give admits nothing by handover and never
  corrupts the counts (no ghost releases).
- A lowered cap never cancels in-flight requests: releases DRAIN toward it
  (a release when inFlight exceeds the cap frees its slot instead of
  handing it to a queued waiter, so the count converges to the lowered cap
  under sustained queue pressure). Admission only ever happens while
  inFlight is below the cap (an acquire queues AT the cap), or on a
  release that leaves inFlight at or below the cap (a handover keeps
  inFlight unchanged, so it is at most the cap); a raised cap applies to
  new acquires immediately and releases queued waiters on the next release
  or acquire.
- `release` never throws. It re-reads the cap inside a guarded read; an
  unreadable cap (a present-but-invalid document, or any unexpected
  failure of the re-read) drains conservatively - the slot is freed, no
  waiter is admitted on an unknown cap - and logs
  `limiter_release_cap_unreadable` with fixed fields only (`providerID`,
  `cause`: `config_error` for the expected document refusal, `unexpected`
  otherwise; never document content). Queued waiters then wait for the
  next release or acquire under a readable cap.
- No periodic timers: the only timers are the unref'd waiter deadlines,
  cleared on release or flight.

## Hook wiring

- `http.request`: after the authorization header is set and before the
  non-essential body-rewrite block, `await limiter.acquire(providerID)`;
  a throw is logged as `request_error` with `scope: "limits"` and
  rethrown. Immediately after a successful acquire the pending entry is
  set with `{ idx, t0, slot }`, where `slot` is the boolean `acquire`
  returned (false for an uncapped acquire) - and re-set on the
  possibly-REPLACED request object after the body rewrite - so correlation
  and the slot survive the swap.
- `http.response`: FIRST thing after the owns() check, the pending entry
  is read and, when it carries `slot: true`, `limiter.release(providerID)`
  runs - before the guarded classification body, so it happens even when
  classification throws. Release never throws: it re-reads the cap inside
  a guarded read, and an unreadable cap drains conservatively and logs.
  The slot flag is CONSUMED on release (the entry itself is kept for
  classification), so a replayed response event for the same request
  releases nothing. A response whose request was never seen, or whose
  acquire took no slot (uncapped), releases nothing (no ghost releases).
  The retry hook is untouched.
- Dispose adds nothing new.

## Known limitation (disclosed)

A slot is released by the host's `http.request` -> `http.response` pair
(verified on 2.3.2). If the response event never arrives for a request
holding a slot, that slot holds until the process ends - observable as a
`limiter_hold` with no matching `limiter_resume`. A slot-reaping deadline
is a named follow-up outside this contract; the estate's caps make the
blast radius one provider's queue, never a wrong-key or unauthenticated
request.

## Logging vocabulary

Structured JSONL, provider-tagged, house style:

- `limits_loaded` { path, providers }
- `limits_missing` { path }
- `limiter_hold` { providerID, cap, inFlight, queueLength, budgetMs }
- `limiter_resume` { providerID, waited }
- `limiter_exhausted` { providerID, cap, waited, budgetMs }
- `limiter_release_cap_unreadable` { providerID, cause } - a release could
  not read the cap and drained conservatively
- `request_error` with `scope: "limits"` on the thrown path

## Environment

- `ZAI_LIMITS_FILE` - the document path; default
  `<ZAI_ACCOUNTS_DIR>/zai-limits.json`. This is the only new env var; the
  budget knob is the existing `ZAI_QUOTA_WAIT_MAX_MS`.

# opencode-zai-multi-account

opencode v2 plugin: multi-provider Z.AI coding-plan key-pool auth, rotation,
and quota hold-and-resume. Original work extracted from the author's private
configuration repository (`matthew-dresden/opencode-config`, branch
`v2-migration` at commit `1857c39`) and ported to the opencode v2 plugin API.
Version 2.0.0 is a native v2 plugin: the v1 `auth: { provider, loader }`
export and the `server()` compat shape are gone.

## What it does

The plugin owns auth at the HTTP boundary for **every provider whose id
starts with `zai-max-`** (today: `zai-max-brim`, `zai-max-accordion`; any
future `zai-max-*` provider is picked up automatically - no plugin change
needed). Each provider draws from the GLM Coding Max subscription endpoint
(`https://api.z.ai/api/coding/paas/v4`) with its own isolated key pool:

- **Per-provider key pools** - `~/.local/share/opencode/zai-accounts-<providerID>.json`
  (chmod 600). Pool state (accounts, active key, disabled set, cooldowns,
  hold stashes) is fully isolated per provider: a quota hold on one provider
  can never delay another.
- **Key pool rotation** - requests carry `Authorization: Bearer <active key>`.
  A `401`/`403` disables the key, rotates, and retries immediately
  (verified: the host honors a plugin `{ retry: true, delay: 0 }` decision on
  auth errors). A `429` puts the key on cooldown and rotates.
- **Never unauthenticated** - a request to any `zai-max-*` provider without a
  usable key raises a loud plugin-attributed error (see the error contract
  below). This replaces the v1 empty-pool fail-soft passthrough and the
  `getAuth()` fallback: no silent unauthenticated requests, ever.
- **Key material is scrubbed at one choke point** - every string `apiKey` in
  a pool file that parses and holds an accounts array is registered with the
  scrubber (`src/redact.js`) before it is validated, so even a rejected key is
  covered. Every error the plugin builds and every log line is scrubbed
  there: a registered key is replaced by `[REDACTED]` in error messages,
  stacks, cause chains, the log and stderr. The guarantees and their limits are listed under Logging. A
  malformed key is reported only by pool file, entry index, and reason class.
- **Host allowlist gate (fail-closed)** - the `Authorization` injection only
  happens when the request URL's host is one of the z.ai hosts the provider
  config declares (`api.z.ai`); any other host passes through untouched: no
  Authorization header, no mutation of the request or body. An unparseable
  URL or a URL without a host fails closed the same way. Every skip is
  logged loudly (`auth_skipped`, reason `host-not-allowed`) - never silent.
- **Quota hold-and-resume** - when the subscription quota is exhausted (`429`
  on a `/coding/` subscription endpoint), the server-derived wait
  (`Retry-After` header, else the configured poll interval) is stashed per
  provider+session and the `retry` hook decides `{ retry: true, delay }`.
  The host applies the delay (verified on opencode 2.3.2: the plugin delay
  replaces the host default backoff), so a quota window surfaces as latency
  instead of a hard error. Concurrent sessions and providers hold
  independently. A `429` from any other endpoint surfaces to the host
  default (the v1 `/coding/` gate).
- **Attempt and hold budgets** - total hold per request is capped at
  `ZAI_QUOTA_WAIT_MAX_MS` and total attempts at `ZAI_MAX_RETRY_ATTEMPTS`
  (default 24); the built-in host max-attempt count remains a hard limit.
  Past either bound the retry decision is `{ retry: false }` with a loud log
  naming the state and the next key-usable time. The rotation breadth per
  request is bounded by `min(pool size, ZAI_MAX_RETRY_ATTEMPTS)`.
- **Model profile enforcement** - the wire body is rewritten so the bundled
  model profile registry (temperature, thinking, reasoning effort per model)
  gets the final word over synthesized reasoning fields.
- **Provider concurrency limits** - the estate-rendered
  `zai-limits.json` document caps each `zai-max-*` provider's in-flight
  requests; past the cap requests hold in a bounded FIFO queue and the cap
  is never bypassed (see the contract section below).
- **Guarded hooks** - every hook callback is wrapped: non-essential failures
  (logging, body rewrite, classification bookkeeping) are logged and the
  request proceeds; auth-path failures (key resolution, header injection)
  fail loudly with a plugin-attributed error instead of degrading silently.
- **Event-driven pool reload** - pool files are re-read when `fs.watch`
  fires (editors save atomically, so the parent directory is watched) plus
  an mtime re-check on every read. No periodic timers.

## Verified host behavior (opencode 2.3.2)

The v2 hook integration is empirically verified on the installed host; the
full evidence is in [SPIKE-RESULTS.md](SPIKE-RESULTS.md). Highlights:

| Question | Finding |
| --- | --- |
| Provider id exposure | `event.model.providerID` on all three hooks; hooks are registered unscoped and filtered on the `zai-max-` prefix, which serves future providers without re-registration |
| Zero-credential dispatch | A custom openai-compatible provider with no apiKey dispatches normally; the plugin-injected `Authorization` header reaches the wire |
| Throw from `http.request` | The run fails, the plugin error surfaces verbatim, and no request is dispatched (fail-fast is safe) |
| Retry decisions | `decision` arrives pre-filled with the host default; the plugin override (including delay) is honored for 429 and 401/403 |
| Request correlation | `http.response` carries the identical `Request` object - per-key classification is exact |

## The error contract (fail fast)

When a request reaches any `zai-max-*` provider whose pool cannot serve it -
missing file, empty pool, unreadable/corrupt/invalid pool file, a malformed
apiKey, no entry with a usable key, all keys hard-disabled, or the
all-cooling hold budget exhausted - the plugin raises:

```
zai-multi-account: provider "<providerID>" has no usable keys: pool file
<path> is missing or empty. Provision a key with: aws ssm get-parameter
--name /brimcapitalgroup/<providerID>/api-key --with-decryption then write
the pool file <path> as {"accounts":[{"label":"<plan>","type":"plan","apiKey":"<key from SSM>"}]} (chmod 600)
```

"is missing or empty" is reserved for a file that is genuinely absent or has
an empty `accounts` list. Every other cause is named instead, with the same
provider, path, and SSM remediation:

| Cause | Detail text after `pool file <path>` |
| --- | --- |
| file cannot be read (a stat failure other than ENOENT, or any read failure, e.g. `EISDIR`, `EACCES`) | `is unreadable (<errno message>); check the path and its permissions` |
| file is not valid JSON | `is corrupt (not valid JSON); fix or re-derive it` |
| JSON is neither an array nor an object with an `accounts` array | `has an invalid shape (...); fix or re-derive it` |
| any entry's `apiKey` is malformed (see Key pool file); the entry numbers are zero-based positions in the file, like `droppedIndices` | `has an invalid apiKey: entry 1 (control-character), entry 3 (too-long) (never echoed); fix or re-derive it` |
| entries exist but none has a usable `apiKey` | `has N entries but none has a usable apiKey (a non-empty string); fix or re-derive it` |

The corrupt text is fixed on purpose: the JSON parser's own message can echo
fragments of the file, so it is never logged or put in the error. The
all-hard-disabled and all-cooling-exhausted variants name their state and the
next key-usable time. In every case the request is never issued without
credentials.

### SSM re-derive recipe

1. Fetch the key (the parameter name is exactly what the error says):

   ```sh
   aws ssm get-parameter --name /brimcapitalgroup/<providerID>/api-key --with-decryption
   ```

2. Write the pool file (never commit it; it lives outside every repo):

   ```sh
   umask 177
   cat > ~/.local/share/opencode/zai-accounts-<providerID>.json <<EOF
   {
     "accounts": [
       { "label": "<plan name>", "type": "plan", "apiKey": "<key from SSM>" }
     ]
   }
   EOF
   chmod 600 ~/.local/share/opencode/zai-accounts-<providerID>.json
   ```

3. The plugin picks the change up event-driven (fs.watch) - no restart.

Multiple keys: repeat the fetch per key (or per provider account) and list
one `accounts` entry per key.

## Key pool file

One file per provider: `~/.local/share/opencode/zai-accounts-<providerID>.json`
(chmod 600). The plugin reads it only; it never writes it, and it must never
be committed anywhere.

```json
{
  "accounts": [
    { "label": "plan-a", "type": "plan", "apiKey": "YOUR_KEY_A" },
    { "label": "plan-b", "type": "plan", "apiKey": "YOUR_KEY_B" }
  ]
}
```

Entries without non-empty string `apiKey` material are dropped, and every
load that drops any logs `pool_entries_dropped` (providerID, path,
droppedCount, droppedIndices - the zero-based positions in the file - and a
reason; never key material). A bare JSON array of accounts is also accepted.
A file that cannot be used at all is classified on load:

- `unreadable`: a stat failure other than ENOENT, or any read failure. A file
  that does not exist (ENOENT on stat) is the documented not-provisioned
  case, not a load failure. An unreadable read is **not** cached against the
  file's mtime (changing permissions does not move it), so the next request
  retries the read and fixing the permissions takes effect without a restart.
- `corrupt`: not valid JSON.
- `invalid-shape`: neither an array nor an object with an `accounts` array.
- `invalid-key`: at least one entry has a non-empty string `apiKey` that
  fails the shape check below. The pool is refused **whole**: there is no
  partial pool and no fallback to the other entries, so `accounts` is empty
  and every request fails fast. The `detail` names only the entry index and
  the reason class, e.g. `entry 1 (control-character), entry 3 (too-long)`
  (at most 10 entries are listed, then `and N more`); key text is never
  echoed anywhere. Entry numbers are zero-based positions in the pool file
  (the same numbering as `droppedIndices`).
  `corrupt`, `invalid-shape` and `invalid-key` stay cached until the file's
  mtime moves.

An `apiKey` must be visible ASCII only (`0x21`-`0x7E`), at least 8
characters, and at most `ZAI_API_KEY_MAX_CHARS` characters (default 512).
Reason classes, in precedence order: `too-long`; `control-character` (any
character below `0x20` or `0x7f`: NUL, CR, LF, TAB, DEL); `whitespace` (a
space); `non-ascii` (above `0x7e`); `too-short` (fewer than 8 characters: the
scrubber ignores anything shorter, so such a key is refused rather than left
unscrubbable; real Z.AI keys are never that short). The check runs whenever
the pool file is (re)loaded, so a changed `ZAI_API_KEY_MAX_CHARS` applies when
the file next reloads, and an already-refused pool stays refused until the
pool file's mtime changes. Entries with a missing or empty `apiKey` keep the
drop behavior above and are not an `invalid-key` refusal.

Each logs a `request_error` line with `scope: "pool_load"` and these fields:
`providerID`, `cause` (the kind above), `code` (the errno code, `unreadable`
only; `UNKNOWN` when the error carried none), `detail` (the fs message for
`unreadable`, the entry index and reason list for `invalid-key`, fixed text
otherwise), and `path`. The request then fails fast
with the matching text above. Permissions looser than 0600 are logged loudly
on every load (`pool_perms_warning`).

## Provider concurrency limits (the zai-limits.json contract)

The plugin enforces per-provider in-flight concurrency caps from a limits
document rendered by the configuration estate. The split of responsibility:
**the estate renders and delivers** the document (the producer half, AzDO
#3061); **this plugin reads and enforces** it at runtime (the consumer half,
AzDO #3062). The plugin never writes it.

The chain is verified end to end (AzDO #2984). The estate resolves the
ratified per-model defaults (glm-5.3: 40, glm-5.3-flash: 50, glm-5.4: 30)
into the agents' fan-out rules at provider_model scope, and renders the
PROVIDER-scope caps into the delivered document - for the two estate zai
providers, exactly `zai-max-brim_1` and `zai-max-brim_2` at 40 each. This
plugin enforces exactly those delivered caps under parallel load: the
integration tests prove a parallel acquire storm admits exactly the cap,
queues the overflow FIFO, hands slots over on release, and exhausts
past-budget waiters without ever bypassing the cap (`tests/unit-limits.test.mjs`,
the ratified-defaults and acquire-storm tests, deterministic mocked clock,
no sleeps).

### The grammar

The document is JSON with a closed top level - exactly `version` and
`providers`. Every provider id must start with `zai-max-` and match
`^[a-z0-9][a-z0-9_-]*$`, and every entry is a JSON object carrying exactly
one knob, `max_concurrent_requests`, an integer from 1 to 256:

```json
{ "version": 1, "providers": { "zai-max-1": { "max_concurrent_requests": 16 } } }
```

The file lives beside the pool files (`~/.local/share/opencode/zai-limits.json`
by default); `ZAI_LIMITS_FILE` moves it. The path is derived lazily on every
use, and every load stats the file with an mtime re-check, so an edit applies
to new requests without a restart. Every refusal is fixed text: the
document's content is never echoed in an error or a log line (offending
entries are named by their 0-based position in key order only), and every
refusal names the path and ends with the remediation - restore the document
rendered by the estate's limits render.

### Severity ladder

| Document state | Behavior |
| --- | --- |
| missing | the limiter is inactive: every provider uncapped, requests proceed; a loud one-time `limits_missing` log on the transition into missing, a silent fast path while it stays missing |
| present but invalid (grammar) or unreadable | fail fast with a `zai-multi-account:` ConfigError at plugin load (setup fails) and again per request (the request errors and never issues; logged as `request_error` with `scope: "limits"`). A failed read or parse is never cached against the mtime, so the next request re-attempts |
| valid | caps are enforced per provider |
| valid, no entry for a provider | that provider is uncapped (the estate renders exactly the declared instances) |

### Hold-and-resume at the cap

A capped provider admits up to `max_concurrent_requests` requests in flight.
Past the cap, requests wait in a FIFO queue: each waiter carries a deadline
of `ZAI_QUOTA_WAIT_MAX_MS`, accounted as a fresh budget per limiter episode,
separately from quota holds. When the budget expires, the waiter is removed
from the queue and rejected with a plugin-attributed error - the cap is
never bypassed. The correlated `http.response` releases the slot on any
response status; a queued waiter receives the slot directly (FIFO handover).
A response whose request was never seen releases nothing, and neither does
the response of a request admitted while the provider was uncapped (no
entry, or the document missing): that acquire took no slot. The slot is
consumed on release, so a replayed response event for the same request
releases nothing. The queue is strictly FIFO: a new request never takes a
free slot ahead of a waiter. Caps are re-read on every acquire and release:
a lowered cap never cancels in-flight requests - releases drain toward the
lowered cap (a release over the lowered cap frees its slot instead of
handing it to a queued waiter); a request is admitted directly only while
in-flight is below the cap (it queues at the cap), and a release hands
over only while in-flight is at or below the cap. A raised cap applies to
new acquires immediately and releases queued waiters on the next release or
acquire. A release that cannot read the cap (the document went invalid)
never throws: it frees the slot, admits nobody, and logs
`limiter_release_cap_unreadable`.

The release rides the host's `http.request` -> `http.response` pair
(verified on 2.3.2: request identity is preserved across the pair). A slot
whose response event never arrives - a host-level failure outside the pair
contract - holds until the process ends; the state is observable as
`limiter_hold` entries with no matching `limiter_resume`. A slot-reaping
deadline is a named follow-up, not part of this contract.

## Logging

Structured JSONL (the `ZAI_MULTI_ACCOUNT_LOG` file, or stderr when unset),
one line per state transition, provider-tagged:

`plugin_loaded` (providerID, poolSize, path), `pool_reloaded`,
`key_rotated`, `key_disabled`, `key_cooldown`, `hold_start`, `hold_resume`,
`hold_exhausted`, `request_error`, plus `correlation_miss`,
`pool_perms_warning`, `hook_non_essential_failure`, and `body` lines, and
the limits events `limits_loaded`, `limits_missing`, `limiter_hold`,
`limiter_resume`, `limiter_exhausted`, and `limiter_release_cap_unreadable`.
Pool-file trouble is never silent. Fields per event (all carry the provider
where one applies; none carries key material):

| Event | Fields | Meaning |
| --- | --- | --- |
| `request_error` with `scope: "pool_load"` | `providerID`, `cause`, `code`, `detail`, `path` | the pool file could not be used; `cause` is one of `unreadable`, `corrupt`, `invalid-shape`, `invalid-key` (see Key pool file) |
| `request_error` with `scope: "pool_reload"` | `providerID`, `error` | a watch-triggered pool reload threw (for example `ZAI_API_KEY_MAX_CHARS` retuned to an invalid value, or the secret registry is full). It is logged instead of escaping the watcher timer; the failed load records no mtime, so the next request re-reads a changed pool file and fails with the same error |
| `request_error` with `scope: "auth"` | `providerID`, `sessionID`, `error` | the host refused the key as an `Authorization` header value; `error` names the provider, account label, the zero-based index in the pool file and the pool file, plus `reason: invalid-header-value`, never any part of the key; the logged text is the thrown text |
| `request_error` with `scope: "limits"` | `providerID`, `sessionID`, `error` | the request was refused by the limiter (budget exhausted) or the limits document is present but invalid/unreadable; the logged text is the thrown text |
| `pool_entries_dropped` | `providerID`, `path`, `droppedCount`, `droppedIndices`, `reason` | entries without usable key material were dropped (`reason` is `missing-or-empty-string-apiKey`; `droppedIndices` are zero-based file positions); logged on every load that drops any |
| `pool_watch_failed` | `providerID`, `dir`, `code`, `error`, `remediation` | fs.watch could not start for a reason other than the pool directory not existing yet; logged once per provider and code. The mtime re-check on read still applies, but live reload is off |
| `pool_watcher_close_failed` | `providerID`, `error` | a watcher failed to close at unload; the remaining watchers are still closed |
| `pool_discovery_failed` | `dir`, `code`, `error`, `note` | the pool directory could not be listed at startup for a reason other than it not existing; pools still load lazily on first request |
| `limits_loaded` | `path`, `providers` | the zai-limits.json document was read and validated; `providers` is the number of entries (see Provider concurrency limits) |
| `limits_missing` | `path` | the zai-limits.json document is absent: the limiter is inactive (uncapped); logged once per transition into missing |
| `limiter_hold` | `providerID`, `cap`, `inFlight`, `queueLength`, `budgetMs` | the request is queued at the provider's concurrency cap, bounded by the budget |
| `limiter_resume` | `providerID`, `waited` | a released slot was handed to the queued waiter |
| `limiter_exhausted` | `providerID`, `cap`, `waited`, `budgetMs` | the waiter's budget expired; the request is rejected, the cap is never bypassed |
| `limiter_release_cap_unreadable` | `providerID`, `cause` | a response's release could not read the cap (`cause` is `config_error` for an invalid/unreadable limits document, `unexpected` otherwise); the slot was freed and no waiter was admitted. Never carries document content |

Key material handling, and what it does and does not guarantee:

- **Registration.** Every string `apiKey` in a pool file that parses and holds
  an accounts array is registered with the scrubber (`src/redact.js`) before
  it is validated, so a rejected key is covered too. For each key the
  scrubber also knows its JSON-escaped form and up to 16 whitespace- or
  control-character-separated segments of at least 8 characters. Values and segments shorter than 8
  characters are never registered (they would garble ordinary text), which is
  why a key shorter than 8 characters is refused as `too-short`.
- **Scrubbing.** Error texts are scrubbed when built (`pluginError`,
  `ConfigError`, `errText`), and every log line is redacted - strings, object
  keys, and whole `Error` objects including their `stack`, `cause` chain and
  `AggregateError` members - before it is serialized. A registered key is
  replaced by `[REDACTED]`. A line that cannot be redacted is dropped, never
  written unscrubbed.
- **Backstop.** Any `Bearer <token>` (any letter case) is scrubbed even when
  the token was never registered. A credential that is neither registered nor
  in `Bearer` form is not recognised: the guarantee is "registered keys and
  Bearer tokens", not "any secret-looking text".
- **Bounds.** The registry holds at most 4096 strings and 1 MiB of
  characters in total and never evicts. A key longer than
  `ZAI_API_KEY_MAX_CHARS` is registered whole, without segments. A pool whose
  keys cannot all be registered fails loudly at load with a `ConfigError`
  naming the limit and the entry index (never key text); restart the host to
  clear the registry.
- **What a key may still show.** The only key-derived text is the masked tail
  in the `keyPrefix` field (and in `to` of the `key_rotated` line the retry
  hook logs on a 401/403 rotation): `****...` plus the final 4 characters
  (`MASK_VISIBLE_CHARS`) of a key at least 16 characters long
  (`MASK_MIN_LENGTH`), e.g. `****...9999`; a shorter key shows only `****`.
  Counting is by Unicode code point, and no leading character is ever shown.
- **Header failures.** A key the host refuses as a header value fails with
  `http.request auth failed ... (reason: invalid-header-value)`, which names
  the provider, account label, zero-based pool file index and pool file, and
  nothing of the key. A key the plugin refused at load is reported only by
  pool file, entry index and reason class.

## How it plugs in (opencode v2)

The plugin default-exports `{ id, setup }` (the structural object pattern -
no runtime dependency on any opencode package). `setup(ctx)` registers
unscoped session hooks; callbacks filter on the `zai-max-` provider prefix:

| Hook | Behavior |
| --- | --- |
| `http.request` | resolves the active pool key (holding while keys merely cool down, bounded), injects the `Authorization` header, enforces the provider's concurrency cap (bounded hold past the cap), rewrites the JSON body through the profile registry |
| `http.response` | releases the limiter slot first (any status, nothing for uncorrelated responses), then classifies `401`/`403` (disable key) and `429` (cooldown + Retry-After hold stash, `/coding/` endpoints only) |
| `retry` | rotates on auth errors and forces an immediate retry; holds and resumes on quota errors within the attempt and hold budgets; past bounds decides `{ retry: false }` |

Consumption is the standard opencode `plugins` config entry. For local
development note that this host version requires a plugin config entry to
point at a directory, not a single file.

## Provider config (v2 schema)

One provider entry per pool; the id must start with `zai-max-`:

```jsonc
{
  "providers": {
    "zai-max-brim": {
      "name": "ZAI Max (brim)",
      "package": "aisdk:@ai-sdk/openai-compatible",
      "settings": {
        "baseURL": "https://api.z.ai/api/coding/paas/v4",
        "timeout": false,
        "headerTimeout": false,
        "chunkTimeout": 21600000
      },
      "models": {
        "glm-5.3": { "name": "GLM 5.3", "limit": { "context": 200000, "output": 8192 } },
        "glm-5.3-flash": { "name": "GLM 5.3 Flash", "limit": { "context": 200000, "output": 8192 } }
      }
    }
  }
}
```

No `apiKey` belongs in the provider config: the plugin injects it. Multiple
providers (`zai-max-brim`, `zai-max-accordion`, ...) each get their own pool
file and hold independently.

## Environment variables

| Variable | Default | Meaning |
| --- | --- | --- |
| `ZAI_ACCOUNTS_DIR` | `~/.local/share/opencode` | base directory holding the per-provider pool files (`zai-accounts-<providerID>.json`) |
| `ZAI_LIMITS_FILE` | unset | the zai-limits.json limits document (provider concurrency caps); default `<ZAI_ACCOUNTS_DIR>/zai-limits.json` |
| `ZAI_QUOTA_WAIT_MAX_MS` | `21600000` (6h) | total hold cap per request across all hold episodes |
| `ZAI_MAX_RETRY_ATTEMPTS` | `24` | total attempt bound per request before the error surfaces |
| `ZAI_QUOTA_POLL_MS` | `300000` (5min) | retry interval for a quota hold when the server sent no `Retry-After` |
| `ZAI_ROTATE_COOLDOWN_MS` | `60000` | how long a rate-limited (429) key is skipped during rotation |
| `ZAI_API_KEY_MAX_CHARS` | `512` | longest `apiKey` (in characters) a pool file may carry; a longer key refuses the whole pool as `invalid-key` (`too-long`). Read each time the pool file is (re)loaded; an already-refused pool stays refused until the pool file's mtime changes |
| `ZAI_QUOTA_WAIT_DISABLED` | unset (`1` disables) | disable hold-and-resume; a 429 surfaces to the host default retry policy |
| `ZAI_MULTI_ACCOUNT_LOG` | unset | log file path (JSON lines, key material scrubbed, keys masked to a short tail); stderr when unset |

All values are read lazily at use time, so retuning applies without a
restart or re-import.

The five numeric knobs (`ZAI_QUOTA_WAIT_MAX_MS`, `ZAI_QUOTA_POLL_MS`,
`ZAI_MAX_RETRY_ATTEMPTS`, `ZAI_ROTATE_COOLDOWN_MS`, `ZAI_API_KEY_MAX_CHARS`)
are validated, never silently defaulted: **unset** uses the default above;
**set** must be a finite number greater than 0. Anything else - non-numeric
text, `0`, a negative number, `Infinity`, `NaN`, or a blank/whitespace-only
value (blank counts as set, so it is invalid) - throws a `zai-multi-account:`
error naming the variable, the offending value, and the fix (set a positive
number, or unset it to use the default). The value is parsed with JavaScript
`Number()` syntax, so decimal, exponent (`1e3`), hex/binary/octal prefixes
(`0x10`, `0b101`, `0o17`) and surrounding whitespace are accepted, while unit
suffixes (`5ms`), thousands separators (`1,000`, `1_000`) and trailing text
are rejected, and the error echoes the JSON-quoted value cut at 64 characters
followed by `...(truncated)`. The check runs at plugin load (`setup`), so a
bad value fails the load before any request; a value retuned to an invalid one
at runtime fails at the next use (the auth path throws, the guarded
retry/response hooks log it and leave the host default in place). The one
knob the pool load itself reads is `ZAI_API_KEY_MAX_CHARS`: retuned invalid at
runtime, a watch-triggered reload logs `request_error` with
`scope: "pool_reload"` rather than crashing the host, and the next request
after the pool file changes fails with the `ConfigError`.

## Design notes

- **Unscoped hooks + prefix filter** (deliberate, over `{providerID}`
  scoping): scoping requires enumerating provider ids at setup time; the
  filter serves every current and future `zai-max-*` provider with one
  registration. Non-zai-max events are returned untouched.
- **Index-keyed rotation bookkeeping** (inherited from v1, deliberately):
  `disabled` and cooldowns are keyed by pool position, so a reload that
  reorders the file can land a stale state on the wrong slot. The cost is
  bounded (one mislabeled request) and self-healing: the failing key is
  re-classified on its next 401/403/429.
- **`/coding/` endpoint gate**: only subscription-endpoint 429s drive
  hold-and-resume, so a provider `baseURL` repoint away from the
  subscription endpoint degrades to plain rotation, exactly like v1.
- **In-request hold for the all-cooling case**: when a fresh request
  arrives while every key is merely rate-limited, the `http.request` hook
  holds until the earliest cooldown expiry (bounded by the budgets) so the
  cooldown surfaces as latency, never as an unauthenticated request. The
  quota path itself holds via host-applied retry delays, not in-hook sleeps.

## Development

```sh
npm test            # node --test over all suites (runs concurrently)
npm run lint        # node --check over every shipped source (same as CI)
npm run check:tarball
npm run check:license
npm run mutation    # the StrykerJS mutation report (advisory; AzDO #2963 phase 1)
```

Zero runtime dependencies. Node >= 20. The test suite also needs `git`,
`bash` and `gitleaks` on `PATH` (the security-hooks suite drives the real
hooks and the scanner; the automerge-gate suite spawns `node`). The mutation
run needs no extra system tools (`npm ci` installs `@stryker-mutator/core`
from the committed lock file).

### Mutation testing (advisory report, AzDO #2963 phase 1)

Every pull request runs the kit's mutation report (`.github/workflows/mutation-report.yml`,
calling the shared kit's reusable workflow, SHA-pinned): StrykerJS mutates
`index.js` and `src/**/*.js` and runs the `test:mutation` suite (the logic
suites; the 21-second process-spawning `security-hooks` and the other meta
suites stay out because the command runner prices the full command per
mutant), then publishes the mutation score, the surviving-mutant table and
the full JSON/HTML reports to the job summary and the `mutation-report`
artifact. The run is advisory: `stryker.config.json` sets
`thresholds.break` to `null`, the check is not in the verdict gate's
required list, and a low score never fails a pull request. It exists to
enumerate the surviving mutants automatically instead of every judge panel
hand-probing for them (the zai PR #12/#13 survivor loop); a minimum-score
gate is the AzDO item's phase 2 and lands only once scores stabilize. Run
it locally with `npm run mutation` - the mutation toolchain needs
node >= 22.18 (the StrykerJS dependency tree's engines floor; the shipped
plugin itself stays Node >= 20). Local baseline at the introduced surface
(macOS arm64, node 22, concurrency 3): score 84.54% - 1234 killed, 18
timeout, 229 survived, 0 no-coverage across 1481 mutants; `redact.js` and
`request-body.js` are the weakest files and the honest next test targets.
CI publishes the authoritative per-PR score.

### Release flow

The release flow rides the shared release kit's reusable workflow
(`matthew-dresden/opencode-release-kit`, AzDO #2962): `.github/workflows/release.yml`
is a SHA-pinned reusable-workflow caller (the verdict-gate caller's pattern).
The two arms of one release, inside the called workflow:

1. Every push of conventional commits to `main` opens or refreshes the
   `chore(release): vX.Y.Z` pull request: the highest bump across the commits
   since the last release tag, with the bumped `package.json` and the
   generated changelog block riding the release branch.
2. The release PR's merge (itself a push of a `chore(release):` commit) tags
   `vX.Y.Z` - tags are immutable release coordinates, created only by the
   release automation, never by hand; the kit's executor refuses to move an
   existing tag - and publishes the GitHub release with notes generated from
   the merged pull requests.

Caller contract (pinned by `tests/release-caller.test.mjs`): the caller pins
the kit's main commit SHA and restates the same SHA as the required
`kit-ref` input (the equality test makes a Dependabot pin bump that skips the
input fail loud); the existing `GH_APP_ID` / `GH_APP_PRIVATE_KEY` repo secrets
pass as the named `app-id` / `app-private-key` workflow-call secrets, never
`secrets: inherit`; the App token is minted at runtime with the least scopes
the arm needs, and the release-bot identity comes from the
`RELEASE_BOT_LOGIN` repo variable. The canary-gated GitHub Packages publish
job moved here verbatim from tag-release.yml: manual `workflow_dispatch` AND
the `REGISTRY_READY` repository variable (intentionally absent until the
canary probe passes), so nothing is ever published until then.

Layout: `ci/` holds the checks the pull-request gate still runs locally
(PR-title validation, release-commit detection, version-immutability
scanning). `tests/release-caller.test.mjs` pins the release caller's shape
(kit pin, kit-ref equality, named-secrets surface, triggers, canary gate,
superseded-machinery removal) and carries the workflow YAML-safety guard over
every workflow's inline `run:` scalars. `tests/mutation-caller.test.mjs` pins
the mutation-report caller's shape the same way (kit pin, pull_request-only
trigger, the exact `contents: read` grant, no secrets) plus the repo-local
Stryker wiring (break null, report paths, command/script equality). Set
`ACTIONLINT_BIN` to a real `actionlint` binary to also run actionlint over
every workflow from the release-caller test file.

## Provenance and disclosure

- Original work by Matthew Dresden; Apache-2.0 (see `LICENSE` and `NOTICE`).
- Extracted from the private `opencode-config` repository; pool files live
  outside every repository and keys are only ever held in memory.
- Publishing this plugin discloses the rotation/hold strategy, not any
  credential material.

## Repository controls

- **CODEOWNERS** (`.github/CODEOWNERS`): `@matthew-dresden` owns every path (`*`) and has explicit rules for these guarded paths: `.github/`, `package.json`, `ci/`, `scripts/`, `.gitleaks.toml`, `githooks/`, and `scripts/security/`. CODEOWNERS routes review requests to the owner (GitHub does not request a review from a pull request's own author); the security kit is described in [`scripts/security/README.md`](./scripts/security/README.md). It blocks a merge only when "Require review from Code Owners" is enabled in branch protection, a setting configured outside this repository's files. A test (`tests/repo-controls.test.mjs`) fails if an explicit rule names a path that no longer exists.
- **Pull request template** (`.github/PULL_REQUEST_TEMPLATE.md`): the verdict gate. A PR stays draft until the code, test, doc, security, and changes-manifest judge verdicts all cover the current head. Any new commit voids prior verdicts. This is process policy: a merge needs a registered verdict-marker approval from an authorized actor plus green required checks, never green CI alone. The marker registry is declared by the repository owner, not by this repository. Which checks are required, and whether a verdict approval is technically enforced, is configured in the repository's branch protection settings, not by this repository's files.
- **Automerge gate** (`.github/workflows/automerge.yml` with `scripts/automerge-gate.mjs`): the arming-point check for that verdict-gate policy. The Automerge workflow enables a pull request's auto-merge only after the gate finds the declared writer's latest marker comment carrying the marker string (`VERDICT-PANEL: APPROVED`) and the pull request's current head sha; a stale-head or absent verdict is one typed refusal line and disarms an armed auto-merge, and an undeclared writer fails closed. The declared writer is the `RELEASE_JUDGE_BOT_LOGIN` repository variable, declared by the repository owner outside this repository's files. Check-greenness at merge time stays with branch protection's required checks.
- **Dependabot Auto-merge** (`.github/workflows/dependabot-auto-merge.yml`): the Dependabot plane rides the `pull_request` trigger behind the author no-op gate (the pull request's author must be `dependabot[bot]` - an unforgeable identity that covers every genuine Dependabot pull request including a human's extra push to the branch; a head-branch-name clause would be forgeable by naming any branch `dependabot/**` - and drafts are refused). It does not use `pull_request_target`, which GitHub blocks in public repositories without an explicit Actions event policy and which startup-failed this workflow with zero jobs on every non-Dependabot pull request since 2026-12-02; the workflow's `permissions` block raises the read-only token a Dependabot-triggered `pull_request` run gets by default.
- **Status checks this repository's workflows report**: `pr-title`, `lint`, `build`, `test`, `license-check`, `tarball-check`, and `version-immutability` (from `.github/workflows/ci.yml`; `version-immutability` is skipped for release-bot PRs), `mutation-report` (from `.github/workflows/mutation-report.yml`, the kit caller - advisory, never required), `gitleaks full-history scan` (from `.github/workflows/security.yml`), and `actionlint` (from `.github/workflows/actionlint.yml`, which runs on every pull request with no path filter so it always reports), and `verdict-gate` (from `.github/workflows/verdict-gate.yml`, the release kit's dual-gate merge check, fail-closed until the owner declares the verdict writer and the judge panel posts a verdict attesting the current head). This list does not say which of them are required; that is configured in branch protection settings. The gate's `required-checks` input is kept aligned with the contexts main's branch protection requires as observed on 2026-12-21, except the three the gate cannot attest by construction - `verdict-gate` (its own run is in flight), `version-immutability` (skipped by design on release-bot PRs) and `CodeQL` (which concluded `neutral` on 19 of the 48 release pull requests that carry a CodeQL check run across the seven fleet repositories; the gate action refuses every conclusion but success while branch protection counts `neutral` as passing) - and it includes the CodeQL default-setup `Analyze (...)` contexts, which no workflow file emits; a protection change needs a matching change to the input.

## License

Apache-2.0

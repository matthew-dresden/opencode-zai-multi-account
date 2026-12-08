// The zai-limits.json reader: the estate-rendered provider concurrency
// limits document (plugin-side contract AzDO #3062; the producer half is
// the estate repo's limits render, config/lib/settings/limits-render.mjs,
// AzDO #3061).
//
// Document grammar (closed, the estate producer's exactly):
//   { "version": 1, "providers": { "<zai-max-* id>": { "max_concurrent_requests": <1..256 integer> } } }
// The top level carries exactly version and providers; every providers
// entry is an object carrying exactly max_concurrent_requests. Every
// refusal is a ConfigError with fixed text naming the path and the
// remediation. Document content is NEVER echoed - no key, no id, no value,
// no parser output; offending entries are named by their 0-based position
// in Object.keys order only.
//
// Loader semantics mirror src/pool.js: stat the path on every load call.
// ENOENT is the documented "missing" state (the limiter is inactive:
// every provider uncapped) with a loud one-time limits_missing log on the
// transition into missing and a silent fast path while it stays missing.
// Any other stat failure, and any read failure, is present-but-unreadable
// and fails fast with a ConfigError naming the path and the errno code -
// never "missing or empty" wording. The mtime short-circuit re-reads only
// when the mtime moved, the path changed, or the load is forced - except
// that a parse/grammar failure (and an unreadable read) leaves the cached
// mtime at 0 so the next request re-attempts and re-throws: an unreadable
// READ is never cached. No periodic timers: a document edit applies on the
// next load call (every acquire and every release re-checks). No fs.watch: the limits
// document is estate-managed and read-only to this plugin, and the per-use
// stat is the whole reload story.
import { readFileSync, statSync } from "node:fs"
import { ConfigError, limitsPath, quotaWaitMaxMs } from "./config.js"
import { errText, logLine, pluginError } from "./log.js"

const REMEDIATION = "restore the document rendered by the estate's limits render"
const ID_PATTERN_TEXT = "^[a-z0-9][a-z0-9_-]*$"
const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9_-]*$/

const state = {
  path: null, // path of the last load observation
  present: false, // whether the last observation found the file on disk
  mtimeMs: 0, // cached mtime of the last successful parse; 0 forces a re-read
  loadedAt: 0, // timestamp of the last successful parse (guards the cache)
  announced: false, // whether the first successful parse has been announced
  caps: new Map(), // providerID -> max_concurrent_requests (valid documents only)
}

// Every grammar refusal is a ConfigError: fixed text first, then the path,
// then the remediation. Never document content.
function grammarError(path, text) {
  return new ConfigError(`${text}: ${path}; ${REMEDIATION}`)
}

function unreadableError(path, err) {
  return new ConfigError(`the zai limits document at ${path} is unreadable (${errText(err)}); ${REMEDIATION}`)
}

// Parse + validate one document against the estate grammar. Returns the
// caps Map; throws the grammar ConfigError on the first offending rule.
function parseLimits(raw, path) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw grammarError(path, "the zai limits document is not a JSON object")
  }
  if (raw.version !== 1) {
    throw grammarError(path, "the zai limits document must carry version 1")
  }
  for (const key of Object.keys(raw)) {
    if (key !== "version" && key !== "providers") {
      throw grammarError(path, "unknown top-level key (the document carries exactly version and providers)")
    }
  }
  const providers = raw.providers
  if (providers === null || typeof providers !== "object" || Array.isArray(providers)) {
    throw grammarError(path, "providers is missing or is not a JSON object of provider entries")
  }
  const caps = new Map()
  Object.keys(providers).forEach((id, position) => {
    if (!(id.startsWith("zai-max-") && PROVIDER_ID_RE.test(id))) {
      throw grammarError(path, `a provider id must start with zai-max- and match ${ID_PATTERN_TEXT} (providers entry ${position})`)
    }
    const entry = providers[id]
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      throw grammarError(path, `the entry of the provider at position ${position} is not a JSON object`)
    }
    const keys = Object.keys(entry)
    if (keys.length !== 1 || keys[0] !== "max_concurrent_requests") {
      throw grammarError(path, `unknown key in the entry of the provider at position ${position} (the entry carries exactly max_concurrent_requests)`)
    }
    const cap = entry.max_concurrent_requests
    if (!Number.isInteger(cap) || cap < 1 || cap > 256) {
      throw grammarError(path, `the max_concurrent_requests cap of the provider at position ${position} must be an integer from 1 to 256`)
    }
    caps.set(id, cap)
  })
  return caps
}

// Load (or re-load) the limits document. Reads only when the file mtime
// moved, the path changed, or the load is forced, so the per-request
// re-check is one stat. A failed read or parse is never cached (the cached
// mtime drops to 0), so the next request re-attempts. Throws ConfigError
// when the document is present but unreadable or invalid: the estate
// declared caps, and the plugin refuses to serve traffic uncapped when
// declared caps cannot be read.
export function loadLimits({ force = false, announce = true } = {}) {
  const path = limitsPath()
  let stat = null
  try {
    stat = statSync(path)
  } catch (err) {
    if (err?.code === "ENOENT") {
      // Missing: the limiter is inactive (uncapped). Loud exactly once per
      // transition into missing, silent on the fast path while it stays
      // missing (first observation of a path counts as the transition).
      if (state.path !== path || state.present) {
        logLine({ event: "limits_missing", path })
      }
      state.path = path
      state.present = false
      state.mtimeMs = 0
      state.loadedAt = 0
      state.caps = new Map()
      return
    }
    state.present = true
    throw unreadableError(path, err)
  }
  state.present = true
  const mtimeMs = stat.mtimeMs
  if (!force && state.path === path && state.loadedAt > 0 && mtimeMs === state.mtimeMs) return

  state.path = path
  let raw
  try {
    raw = JSON.parse(readFileSync(path, "utf-8"))
  } catch (err) {
    // An unreadable read (EISDIR, ...) or a corrupt document is never
    // cached against the mtime (chmod and fixes do not move it): the next
    // request must retry the read.
    state.mtimeMs = 0
    state.loadedAt = 0
    if (err instanceof SyntaxError) {
      // Fixed text: the JSON parser's message can echo file content, so it
      // is deliberately discarded.
      throw grammarError(path, "the zai limits document is not valid JSON")
    }
    throw unreadableError(path, err)
  }
  let caps
  try {
    caps = parseLimits(raw, path)
  } catch (err) {
    // A grammar failure keeps the cached mtime at 0: the next request
    // re-attempts and re-throws (the document can be restored at any time).
    state.mtimeMs = 0
    state.loadedAt = 0
    throw err
  }
  state.caps = caps
  state.mtimeMs = mtimeMs
  state.loadedAt = Date.now()
  if (!state.announced) {
    state.announced = true
    if (announce) logLine({ event: "limits_loaded", path, providers: caps.size })
  } else {
    logLine({ event: "limits_loaded", path, providers: caps.size })
  }
}

// The cap for one provider from the current document: a number 1..256 when
// the document declares one, undefined when the provider is unlisted or the
// document is missing (uncapped). Present-but-unreadable and grammar-invalid
// documents throw (ConfigError) - never a silent uncapped downgrade of a
// declared cap.
export function capFor(providerID) {
  loadLimits()
  return state.caps.get(providerID)
}

// Per-provider in-flight concurrency enforcement over the loaded caps.
//
// acquire(providerID) re-reads the caps on EVERY call (one cheap stat),
// so a limits-file edit applies to new acquires without a restart. It
// resolves to a boolean: true when the acquire TOOK a slot (a counted
// admission, or a handover/drain admission of a queued waiter) and false
// when the provider is uncapped (an unlisted provider or a missing
// document) - an uncapped acquire counts nothing, so its response must
// release nothing. The queue is FIFO and strict: a new acquire first drains
// the queue under the fresh cap (a raised cap admits queued waiters, in
// order), and never takes a free slot ahead of a waiter. At the cap the
// waiter joins the queue carrying its own ZAI_QUOTA_WAIT_MAX_MS deadline -
// the budget is accounted SEPARATELY from quota holds (a fresh budget per
// limiter episode). On expiry the waiter is removed from the queue and
// rejected with a plugin-attributed error: the cap is never bypassed.
//
// release(providerID) re-reads the CURRENT cap and converges: while
// inFlight exceeds the cap (a lowered cap) a release is a pure decrement
// and admits nobody - admitting the FIFO head would be count-preserving
// and never drain toward the lowered cap. Otherwise the slot goes
// directly to the FIFO head (a HANDOVER: inFlight unchanged, its deadline
// cleared) or, with an empty queue, is freed; then the queue drains in
// FIFO order while the provider is uncapped or inFlight is below the cap
// (a raised cap releases every waiter it has room for). A release with no
// slot to give is a no-op that never corrupts the counts (no ghost
// releases). A lowered cap never cancels in-flight requests: they drain
// toward the lowered cap, and only new acquires and releases compare
// against it. release never throws: it re-reads the cap inside a guarded
// read, and an unreadable cap (present-but-invalid document, or any
// unexpected failure) is logged as limiter_release_cap_unreadable and
// drains conservatively - the slot is freed, no waiter is admitted on an
// unknown cap, and the next acquire or release under a readable cap
// drains the queue.
export class ProviderLimiter {
  constructor() {
    this.inFlight = new Map() // providerID -> slots in use
    this.queues = new Map() // providerID -> FIFO [{ resolve, reject, since, timer }]
  }

  // Admits queued waiters in FIFO order while the provider is uncapped or
  // inFlight is below the cap; each admission takes (counts) a slot.
  #drain(providerID, cap) {
    const queue = this.queues.get(providerID)
    while (queue && queue.length > 0) {
      const current = this.inFlight.get(providerID) || 0
      if (cap !== undefined && current >= cap) return
      this.inFlight.set(providerID, current + 1)
      this.#resume(providerID, queue.shift())
    }
  }

  #resume(providerID, waiter) {
    clearTimeout(waiter.timer)
    logLine({ event: "limiter_resume", providerID, waited: Date.now() - waiter.since })
    waiter.resolve(true)
  }

  async acquire(providerID) {
    const cap = capFor(providerID)
    this.#drain(providerID, cap)
    if (cap === undefined) return false // uncapped: unlisted provider, or missing document
    const current = this.inFlight.get(providerID) || 0
    // After the drain a non-empty queue implies inFlight >= cap, so a free
    // slot is never taken ahead of a waiter.
    if (current < cap) {
      this.inFlight.set(providerID, current + 1)
      return true
    }
    const budgetMs = quotaWaitMaxMs()
    const since = Date.now()
    const waiter = { resolve: null, reject: null, since, timer: null }
    const gate = new Promise((resolve, reject) => {
      waiter.resolve = resolve
      waiter.reject = reject
    })
    waiter.timer = setTimeout(() => {
      const queue = this.queues.get(providerID)
      const at = queue ? queue.indexOf(waiter) : -1
      if (at !== -1) queue.splice(at, 1)
      const waited = Date.now() - since
      logLine({ event: "limiter_exhausted", providerID, cap, waited, budgetMs })
      waiter.reject(
        pluginError(
          `provider "${providerID}" is at its concurrency cap of ${cap}; ` +
            `waited ${waited}ms of the ${budgetMs}ms budget; refusing to bypass the provider cap`,
        ),
      )
    }, budgetMs)
    waiter.timer.unref?.() // never hold the process open for a waiter deadline
    const queue = this.queues.get(providerID) ?? []
    queue.push(waiter)
    this.queues.set(providerID, queue)
    logLine({ event: "limiter_hold", providerID, cap, inFlight: current, queueLength: queue.length, budgetMs })
    return gate
  }

  release(providerID) {
    let cap
    try {
      cap = capFor(providerID) // a fresh stat: the same cost class as acquire
    } catch (err) {
      // release must never throw (the pinned hook contract), so every
      // failure of the cap re-read - the expected ConfigError of a
      // present-but-invalid document, or anything unexpected - is logged
      // with fixed fields only (never document content) and drains
      // conservatively: the slot is freed, nobody is admitted on an
      // unknown cap.
      logLine({
        event: "limiter_release_cap_unreadable",
        providerID,
        cause: err instanceof ConfigError ? "config_error" : "unexpected",
      })
      const current = this.inFlight.get(providerID) || 0
      if (current > 0) this.inFlight.set(providerID, current - 1)
      return
    }
    const current = this.inFlight.get(providerID) || 0
    if (cap !== undefined && current > cap) {
      // Lowered-cap convergence: the release drains one slot instead of
      // admitting - a count-preserving handover would keep inFlight above
      // the lowered cap forever.
      this.inFlight.set(providerID, current - 1)
      return
    }
    if (current > 0) {
      const queue = this.queues.get(providerID)
      if (queue && queue.length > 0) {
        // Direct handover to the FIFO head: inFlight unchanged, deadline cleared.
        this.#resume(providerID, queue.shift())
      } else {
        this.inFlight.set(providerID, current - 1)
      }
    }
    // A raised cap (or a conservative drain) can leave room under the cap
    // with waiters still queued: admit them in FIFO order.
    this.#drain(providerID, cap)
  }
}

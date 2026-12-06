// Per-provider key-pool registry.
//
// One isolated pool per provider id (state lives in the pool object):
//   { providerID, accounts, active, disabled, limitedUntil, loadFailure, ... }
// There is no shared or global pool state - a quota hold, cooldown, or
// disable on one provider can never touch another.
//
// Reload is event-driven only: an fs.watch on the pool file's parent
// directory (editors save atomically, so the directory is the reliable
// watch target) plus an mtime re-check on every read. No periodic timers.
// Pool files are never written by this plugin; permissions looser than 0600
// are logged loudly on every load.
//
// Every load is classified, never collapsed into "empty": a file that is
// unreadable (a stat failure other than ENOENT, or any read failure - an
// ENOENT from the read itself, after a successful stat, counts), corrupt (not
// valid JSON) or of an invalid shape records
// pool.loadFailure = { kind, detail[, code] } (null on a clean load or a
// genuinely missing file: ENOENT is excused on the stat step only) so the
// fail-fast error names the real cause. An unreadable READ is not cached
// against the file mtime (chmod does not move it), so the next request
// retries; corrupt and invalid-shape stay cached until the mtime moves. Entries dropped for lacking apiKey material are logged on every
// load (pool_entries_dropped). Watcher-setup, watcher-close and discovery
// failures are logged too; only ENOENT (nothing provisioned yet) is quiet.
// Texts are fixed: a raw JSON.parse message can echo file content, so it is
// never logged or interpolated.
import { readFileSync, readdirSync, statSync, watch } from "node:fs"
import { basename, dirname } from "node:path"
import { accountsDir, poolPath as poolPathFor } from "./config.js"
import { errCode, errText, logLine } from "./log.js"

const pools = new Map() // providerID -> pool state
const watchers = new Map() // providerID -> { watcher, debounce }
const watchFailuresLogged = new Set() // `${providerID}:${code}` already reported

const DROP_REASON = "missing-or-empty-string-apiKey"
const SHAPE_DETAIL = 'expected a JSON array of accounts or an object with an "accounts" array'

// The pool file path is derived lazily on every use so a ZAI_ACCOUNTS_DIR
// retune applies without a restart.
export function pathOf(providerID) {
  return poolPathFor(providerID)
}

export function allPools() {
  return [...pools.values()]
}

export function getPool(providerID) {
  let pool = pools.get(providerID)
  if (!pool) {
    pool = {
      providerID,
      accounts: [],
      active: 0,
      disabled: new Set(),
      limitedUntil: new Map(),
      mtimeMs: 0,
      announced: false,
      loadedAt: 0,
      loadFailure: null, // { kind, detail[, code] } of the last load, or null
      entryCount: 0, // entries present in the last successfully parsed file
    }
    pools.set(providerID, pool)
  }
  return pool
}

// Shared inspector: accepts the documented {"accounts":[...]} envelope or a
// bare array; keeps only entries with non-empty string apiKey material and
// reports the indices (in the file) of the entries it dropped. shapeValid is
// false when the JSON is neither an array nor an object with an accounts array.
export function inspectPool(raw) {
  const entries = Array.isArray(raw) ? raw : raw?.accounts
  if (!Array.isArray(entries)) return { shapeValid: false, entryCount: 0, accounts: [], droppedIndices: [] }
  const accounts = []
  const droppedIndices = []
  entries.forEach((a, index) => {
    if (!(a && typeof a.apiKey === "string" && a.apiKey.length > 0)) {
      droppedIndices.push(index)
      return
    }
    accounts.push({
      label: typeof a.label === "string" ? a.label : `key-${accounts.length + 1}`,
      type: typeof a.type === "string" ? a.type : "plan",
      apiKey: a.apiKey,
    })
  })
  return { shapeValid: true, entryCount: entries.length, accounts, droppedIndices }
}

function unreadableFailure(err) {
  return { kind: "unreadable", code: errCode(err), detail: errText(err) }
}

// Read + parse + inspect one pool file. Returns { failure } or the
// inspection. The corrupt detail is fixed text: the JSON.parse error is
// deliberately discarded because its message can echo file content.
function readPoolFile(path) {
  let text
  try {
    text = readFileSync(path, "utf-8")
  } catch (err) {
    return { failure: unreadableFailure(err) }
  }
  let raw
  try {
    raw = JSON.parse(text)
  } catch {
    return { failure: { kind: "corrupt", detail: "not valid JSON" } }
  }
  const inspected = inspectPool(raw)
  if (!inspected.shapeValid) return { failure: { kind: "invalid-shape", detail: SHAPE_DETAIL } }
  return inspected
}

// The fail-fast detail for a pool without usable accounts, derived from how
// the last load went. "is missing or empty" is reserved for the genuinely
// missing/empty case.
export function poolUnusableDetail(pool) {
  const failure = pool.loadFailure
  if (failure?.kind === "unreadable") return `is unreadable (${failure.detail}); check the path and its permissions`
  if (failure?.kind === "corrupt") return `is corrupt (${failure.detail}); fix or re-derive it`
  if (failure?.kind === "invalid-shape") return `has an invalid shape (${failure.detail}); fix or re-derive it`
  if (pool.entryCount > 0) return `has ${pool.entryCount} entries but none has a usable apiKey (a non-empty string); fix or re-derive it`
  return "is missing or empty"
}

function recordFailure(pool, providerID, path, failure) {
  pool.loadFailure = failure
  pool.entryCount = 0
  logLine({ event: "request_error", providerID, scope: "pool_load", cause: failure.kind, code: failure.code, detail: failure.detail, path })
}

// Load (or re-load) the pool for a provider. Reads only when the file mtime
// moved past the last load, so the per-request read path is cheap. Force
// bypasses the mtime short-circuit (first touch, watch events).
export function loadPool(providerID, { force = false, announce = true } = {}) {
  const pool = getPool(providerID)
  const path = pathOf(providerID)
  let stat = null
  try {
    stat = statSync(path)
  } catch (err) {
    // Only ENOENT means "not provisioned"; every other stat failure (ENOTDIR,
    // EACCES, ...) is a real, named cause. (throwIfNoEntry:false is not used:
    // it also swallows ENOTDIR.)
    if (err?.code !== "ENOENT") {
      pool.accounts = []
      pool.mtimeMs = 0
      recordFailure(pool, providerID, path, unreadableFailure(err))
      return pool
    }
  }
  if (!stat) {
    pool.loadFailure = null
    pool.entryCount = 0
    if (pool.accounts.length > 0 || force) {
      pool.accounts = []
      pool.mtimeMs = 0
      logLine({ event: "pool_reloaded", providerID, poolSize: 0, path, reason: "file missing" })
    }
    return pool
  }
  const mtimeMs = stat.mtimeMs
  if (!force && pool.loadedAt > 0 && mtimeMs === pool.mtimeMs) return pool

  pool.loadFailure = null
  pool.entryCount = 0
  let accounts = []
  const result = readPoolFile(path)
  if (result.failure) {
    recordFailure(pool, providerID, path, result.failure)
  } else {
    accounts = result.accounts
    pool.entryCount = result.entryCount
    if (result.droppedIndices.length > 0) {
      logLine({
        event: "pool_entries_dropped",
        providerID,
        path,
        droppedCount: result.droppedIndices.length,
        droppedIndices: result.droppedIndices,
        reason: DROP_REASON,
      })
    }
  }
  const perms = stat.mode & 0o777
  if ((perms & 0o077) !== 0) {
    logLine({
      event: "pool_perms_warning",
      providerID,
      path,
      mode: `0${perms.toString(8)}`,
      detail: "pool file permissions are looser than 0600; tighten with chmod 600",
    })
  }
  pool.accounts = accounts
  // An unreadable READ is never cached against the mtime: chmod does not move
  // it, so the next request must retry the read.
  if (result.failure?.kind === "unreadable") {
    pool.mtimeMs = 0
  } else {
    pool.mtimeMs = mtimeMs
    pool.loadedAt = Date.now()
  }
  if (pool.active >= pool.accounts.length) pool.active = 0
  if (!pool.announced) {
    pool.announced = true
    if (announce) logLine({ event: "plugin_loaded", providerID, poolSize: accounts.length, path })
  } else {
    logLine({ event: "pool_reloaded", providerID, poolSize: accounts.length, path })
  }
  return pool
}

// Event-driven reload: watch the pool's parent directory and re-read on any
// event touching the pool file (filename can be null on some platforms - in
// that case re-read unconditionally; the mtime check makes it free). The
// debounce collapses edit bursts into one reload. On macOS the first change
// event after install can be dropped or delayed by FSEvents batching; the
// mtime re-check on read is the safety net that keeps edits applying
// without a restart.
//
// A watcher-setup failure other than ENOENT (the pool directory does not
// exist yet: the documented not-provisioned case) is logged once per
// provider+code. watchFn is injectable so the failure paths are testable.
export function watchPool(providerID, { watchFn = watch } = {}) {
  if (watchers.has(providerID)) return
  const dir = dirname(pathOf(providerID))
  const file = basename(pathOf(providerID))
  try {
    const watcher = watchFn(dir, (_event, filename) => {
      if (filename !== null && filename !== file) return
      const existing = watchers.get(providerID)
      if (existing?.debounce) clearTimeout(existing.debounce)
      const debounce = setTimeout(() => {
        const w = watchers.get(providerID)
        if (w) w.debounce = null
        loadPool(providerID, { force: true })
      }, 50)
      watchers.set(providerID, { watcher, debounce })
    })
    watcher.unref?.()
    watchers.set(providerID, { watcher, debounce: null })
  } catch (err) {
    // ENOENT: no pool directory yet. The fail-fast path at request time
    // names the expected path; watching stays off until a pool exists there.
    if (err?.code === "ENOENT") return
    const code = errCode(err)
    const memo = `${providerID}:${code}`
    if (watchFailuresLogged.has(memo)) return // resolveUsableIndex calls this per request
    watchFailuresLogged.add(memo)
    logLine({
      event: "pool_watch_failed",
      providerID,
      dir,
      code,
      error: errText(err),
      remediation:
        "live fs.watch reload is off for this provider; the mtime re-check on every read still applies, so edits are picked up on the next request. Fix the cause (permissions, watcher limits) and restart to re-enable live reload",
    })
  }
}

export function disposeWatchers() {
  for (const [providerID, w] of watchers) {
    if (w.debounce) clearTimeout(w.debounce)
    try {
      w.watcher.close()
    } catch (err) {
      logLine({ event: "pool_watcher_close_failed", providerID, error: errText(err) })
    }
  }
  watchers.clear()
  watchFailuresLogged.clear()
}

// Discover provisioned pools on disk at setup time (zai-accounts-<prefix>*.json)
// so plugin_loaded is emitted per provider without waiting for first traffic.
// ENOENT (no pool directory yet) is quiet; any other readdir failure is
// logged and yields [] - setup must not die for providers whose pool files
// are individually readable, they still load lazily on first request.
// readdirFn is injectable so the failure paths are testable.
export function discoverPoolProviders(prefix, { readdirFn = readdirSync } = {}) {
  const dir = accountsDir()
  let entries
  try {
    entries = readdirFn(dir)
  } catch (err) {
    if (err?.code !== "ENOENT") {
      logLine({
        event: "pool_discovery_failed",
        dir,
        code: errCode(err),
        error: errText(err),
        note: "pools are not announced at startup; each pool still loads lazily on its first request",
      })
    }
    return []
  }
  return entries
    .filter((name) => name.startsWith(`zai-accounts-${prefix}`) && name.endsWith(".json"))
    .map((name) => name.slice("zai-accounts-".length, -".json".length))
}

// Unit tests: pool loading, shape parsing, permissions audit, mtime
// re-check, event-driven (fs.watch) reload, and discovery. Per-scenario
// provider ids isolate pool state inside one module instance; files run in
// separate processes so file-level env is safe.
import { test, after, mock } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync, readFileSync, rmSync, utimesSync, mkdirSync, chmodSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { withEnv } from "./helpers/env.mjs"

const work = mkdtempSync(join(tmpdir(), "zma-pool-test-"))
const LOG = join(work, "pool.log")

process.env.ZAI_ACCOUNTS_DIR = work
process.env.ZAI_MULTI_ACCOUNT_LOG = LOG

const { inspectPool, getPool, loadPool, poolUnusableDetail, watchPool, disposeWatchers, discoverPoolProviders, pathOf, MAX_INVALID_KEYS_LISTED } = await import("../src/pool.js")
const { apiKeyMaxChars, API_KEY_MAX_CHARS_DEFAULT } = await import("../src/config.js")
const { MIN_SECRET_CHARS } = await import("../src/redact.js")
const { cooldown, disable } = await import("../src/rotation.js")
const { poolPath, ssmCommand } = await import("../src/config.js")

function readLog() {
  try {
    return readFileSync(LOG, "utf-8").trim().split("\n").filter((l) => l.length > 0).map((l) => JSON.parse(l))
  } catch {
    return []
  }
}

const SHAPE_TEXT = 'expected a JSON array of accounts or an object with an "accounts" array'

// The runtime's own message for a failing syscall, so exact assertions on
// unreadable details stay deterministic across platforms.
function errorMessageOf(fn) {
  try {
    fn()
  } catch (err) {
    return err.message
  }
  throw new Error("precondition: the syscall was expected to fail")
}

function writePool(providerID, accounts, mode) {
  const path = poolPath(providerID)
  writeFileSync(path, JSON.stringify({ accounts }))
  if (mode !== undefined) utimesSync(path, new Date(), new Date(Date.now() + 1000))
}

after(() => {
  disposeWatchers()
  rmSync(work, { recursive: true, force: true })
})

// Points the pool directory somewhere for one callback and always restores it.
function withAccountsDir(dir, fn) {
  process.env.ZAI_ACCOUNTS_DIR = dir
  try {
    return fn()
  } finally {
    process.env.ZAI_ACCOUNTS_DIR = work
  }
}

// --- inspectPool shape ---

test("inspectPool accepts the documented {accounts:[...]} envelope and keeps labeled entries", () => {
  const inspected = inspectPool({ accounts: [{ label: "plan-a", type: "plan", apiKey: "key-a-0001" }] })
  assert.equal(inspected.shapeValid, true)
  assert.equal(inspected.entryCount, 1)
  assert.deepEqual(inspected.accounts, [{ label: "plan-a", type: "plan", apiKey: "key-a-0001", fileIndex: 0 }])
  assert.deepEqual(inspected.droppedIndices, [])
})

test("inspectPool keeps a custom label and type, and an apiKey of exactly the minimum length is still usable", () => {
  const minimal = "k".repeat(MIN_SECRET_CHARS)
  const inspected = inspectPool([{ label: "team-a", type: "max-plan", apiKey: minimal }, { label: "team-b", type: "lite", apiKey: `${minimal}k` }])
  assert.deepEqual(inspected.accounts, [
    { label: "team-a", type: "max-plan", apiKey: minimal, fileIndex: 0 },
    { label: "team-b", type: "lite", apiKey: `${minimal}k`, fileIndex: 1 },
  ])
  assert.deepEqual(inspected.droppedIndices, [])
})

test("inspectPool pins empty-string metadata: '' label and '' type are kept verbatim", () => {
  const inspected = inspectPool([{ label: "", type: "", apiKey: "key-empty-meta-0001" }])
  assert.deepEqual(inspected.accounts, [{ label: "", type: "", apiKey: "key-empty-meta-0001", fileIndex: 0 }])
  assert.deepEqual(inspected.droppedIndices, [])
})

test("inspectPool drops a non-string apiKey even when it has a length ([\"k\"], {length:1}, true) and reports the exact indices", () => {
  const inspected = inspectPool([{ apiKey: ["k"] }, { apiKey: "ok-key-0001" }, { apiKey: { length: 1 } }, { apiKey: true }, { apiKey: new String("boxed") }, { apiKey: 7 }])
  assert.deepEqual(inspected.accounts.map((a) => a.apiKey), ["ok-key-0001"])
  assert.deepEqual(inspected.droppedIndices, [0, 2, 3, 4, 5])
  assert.equal(inspected.entryCount, 6)
})

test("inspectPool: an envelope carrying a length property is still an envelope, and a string is never an account list", () => {
  const inspected = inspectPool({ length: 1, accounts: [{ apiKey: "key-len-0001" }] })
  assert.equal(inspected.shapeValid, true)
  assert.deepEqual(inspected.accounts.map((a) => a.apiKey), ["key-len-0001"])
  for (const junk of ["abc", { length: 3 }, 7, true]) assert.equal(inspectPool(junk).shapeValid, false)
})

test("inspectPool ignores a non-string label or type ([\"x\"], {length:1}, 7, true) and falls back to the defaults", () => {
  const inspected = inspectPool([
    { label: ["x"], type: ["y"], apiKey: "key-d-0001" },
    { label: { length: 1 }, type: { length: 1 }, apiKey: "key-d-0002" },
    { label: 7, type: 7, apiKey: "key-d-0003" },
    { label: true, type: true, apiKey: "key-d-0004" },
  ])
  assert.deepEqual(inspected.accounts.map((a) => [a.label, a.type]), [["key-1", "plan"], ["key-2", "plan"], ["key-3", "plan"], ["key-4", "plan"]])
})

test("inspectPool defaults label and type independently: a custom label survives a missing type, a custom type survives a missing label", () => {
  const { accounts } = inspectPool([{ label: "x", apiKey: "key-i1-0001" }, { type: "max", apiKey: "key-i2-0001" }, { label: "y", type: "lite", apiKey: "key-i3-0001" }, { apiKey: "key-i4-0001" }])
  assert.deepEqual(accounts, [
    { label: "x", type: "plan", apiKey: "key-i1-0001", fileIndex: 0 },
    { label: "key-2", type: "max", apiKey: "key-i2-0001", fileIndex: 1 },
    { label: "y", type: "lite", apiKey: "key-i3-0001", fileIndex: 2 },
    { label: "key-4", type: "plan", apiKey: "key-i4-0001", fileIndex: 3 },
  ])
})

test("inspectPool accepts a bare array", () => {
  const { accounts } = inspectPool([{ label: "b", apiKey: "key-b-0001" }])
  assert.equal(accounts.length, 1)
  assert.equal(accounts[0].apiKey, "key-b-0001")
})

test("inspectPool drops entries without non-empty string apiKey material and reports their indices", () => {
  const inspected = inspectPool({
    accounts: [{ label: "ok", apiKey: "key-ok-0001" }, { label: "empty", apiKey: "" }, { label: "wrong", apiKey: 42 }, null, { label: "no-key" }],
  })
  assert.deepEqual(inspected.accounts.map((a) => a.apiKey), ["key-ok-0001"])
  assert.deepEqual(inspected.droppedIndices, [1, 2, 3, 4])
  assert.equal(inspected.entryCount, 5)
})

test("inspectPool defaults missing label/type and flags junk shapes invalid with no accounts", () => {
  const { accounts } = inspectPool([{ apiKey: "key-c-0001" }])
  assert.equal(accounts[0].label, "key-1")
  assert.equal(accounts[0].type, "plan")
  for (const junk of ["nope", null, { accounts: "nope" }]) {
    const inspected = inspectPool(junk)
    assert.equal(inspected.shapeValid, false)
    assert.deepEqual(inspected.accounts, [])
    assert.deepEqual(inspected.droppedIndices, [])
    assert.equal(inspected.entryCount, 0)
  }
})

test("inspectPool keeps a well-formed apiKey verbatim, and refuses (never trims) a key with padding whitespace", () => {
  assert.equal(inspectPool([{ apiKey: "key-pad-0001" }]).accounts[0].apiKey, "key-pad-0001")
  const padded = inspectPool([{ apiKey: " key-pad-0001 " }])
  assert.deepEqual(padded.accounts, [], "a padded key is refused whole, not trimmed")
  assert.deepEqual(padded.invalidKeys, [{ index: 0, reason: "whitespace" }])
})

test("inspectPool records each kept account's zero-based position in the file (fileIndex), skipping dropped entries", () => {
  const inspected = inspectPool([{ label: "gone" }, { apiKey: "key-fi-0001" }, { apiKey: "" }, { apiKey: "key-fi-0002" }])
  assert.deepEqual(inspected.accounts.map((a) => a.fileIndex), [1, 3])
})

test("inspectPool numbers default labels by position among kept accounts, not by file index", () => {
  assert.deepEqual(inspectPool([{ apiKey: "" }, { apiKey: "key-k-0001" }]).accounts.map((a) => a.label), ["key-1"])
  const gap = inspectPool([{ apiKey: "key-a-0001" }, { label: "dropped" }, { apiKey: "key-b-0001" }])
  assert.deepEqual(gap.droppedIndices, [1])
  assert.deepEqual(gap.accounts.map((a) => a.label), ["key-1", "key-2"])
})

// --- loadPool: missing file, first load, announce ---

test("loadPool on a missing file: empty pool, no throw", () => {
  const pool = loadPool("zai-max-pool-missing")
  assert.deepEqual(pool.accounts, [])
  assert.equal(getPool("zai-max-pool-missing"), pool)
})

test("loadPool reads the pool, announces plugin_loaded with provider, poolSize, path", () => {
  writePool("zai-max-pool-a", [{ label: "a1", type: "plan", apiKey: "brim-key-0000001" }, { label: "a2", type: "plan", apiKey: "brim-key-0000002" }])
  loadPool("zai-max-pool-a")
  const line = readLog().find((l) => l.event === "plugin_loaded" && l.providerID === "zai-max-pool-a")
  assert.ok(line, `plugin_loaded must be logged, saw: ${JSON.stringify(readLog().map((l) => l.event))}`)
  assert.equal(line.poolSize, 2)
  assert.equal(line.path, poolPath("zai-max-pool-a"))
})

test("loadPool does not re-announce on subsequent loads", () => {
  writePool("zai-max-pool-a", [{ label: "a1", type: "plan", apiKey: "brim-key-0000001" }], 1) // bump mtime
  loadPool("zai-max-pool-a")
  const announces = readLog().filter((l) => l.event === "plugin_loaded" && l.providerID === "zai-max-pool-a")
  assert.equal(announces.length, 1, "plugin_loaded must fire exactly once per provider")
})

// --- permissions audit ---

test("loadPool loudly warns when pool perms are looser than 0600, and stays quiet at 0600", () => {
  const path = poolPath("zai-max-pool-perms")
  writePool("zai-max-pool-perms", [{ label: "p", apiKey: "perm-key-000001" }])
  chmodSync(path, 0o644)
  loadPool("zai-max-pool-perms", { force: true })
  const warns = readLog().filter((l) => l.event === "pool_perms_warning" && l.providerID === "zai-max-pool-perms")
  assert.equal(warns.length, 1, `perms warning must be logged once, saw: ${JSON.stringify(readLog().map((l) => l.event))}`)
  assert.equal(warns[0].mode, "0644")
  assert.match(warns[0].detail, /chmod 600/)

  chmodSync(path, 0o600)
  loadPool("zai-max-pool-perms", { force: true })
  assert.equal(
    readLog().filter((l) => l.event === "pool_perms_warning" && l.providerID === "zai-max-pool-perms").length,
    1,
    "a 0600 pool must not produce a perms warning",
  )
})

for (const mode of [0o620, 0o602, 0o610, 0o601, 0o660, 0o666, 0o640, 0o604, 0o070, 0o044, 0o007]) {
  const shown = `0${mode.toString(8)}`
  test(`loadPool warns for a ${shown} pool with the exact mode string`, () => {
    const id = `zai-max-pool-mode-${shown}`
    writePool(id, [{ apiKey: "perm-key-000004" }])
    chmodSync(poolPath(id), mode)
    loadPool(id, { force: true })
    const warns = eventsOf(id, "pool_perms_warning")
    assert.equal(warns.length, 1)
    assert.equal(warns[0].mode, shown)
  })
}

for (const mode of [0o600, 0o700, 0o400, 0o500]) {
  const shown = `0${mode.toString(8)}`
  test(`loadPool stays quiet for an owner-only ${shown} pool`, () => {
    const id = `zai-max-pool-quiet-${shown}`
    writePool(id, [{ apiKey: "perm-key-000005" }])
    chmodSync(poolPath(id), mode)
    loadPool(id, { force: true })
    assert.deepEqual(eventsOf(id, "pool_perms_warning"), [])
  })
}

// Special bits (setuid/setgid/sticky) are not part of the logged mode: the
// audit looks at the rwx bits only. The precondition proves the OS kept the
// special bit, otherwise the case could not distinguish a masked mode.
for (const [mode, shownMode, warns] of [
  [0o4644, "0644", true],
  [0o2644, "0644", true],
  [0o1644, "0644", true],
  [0o4600, null, false],
  [0o2600, null, false],
  [0o1600, null, false],
]) {
  test(`loadPool audits only the rwx bits of a 0${mode.toString(8)} pool: ${warns ? `warns with mode ${shownMode}` : "owner-only, no warning"}`, () => {
    const id = `zai-max-pool-special-0${mode.toString(8)}`
    writePool(id, [{ apiKey: "perm-key-000006" }])
    chmodSync(poolPath(id), mode)
    assert.equal(statSync(poolPath(id)).mode & 0o7777, mode, "precondition: this OS kept the special bit on a regular file")
    loadPool(id, { force: true })
    const events = eventsOf(id, "pool_perms_warning")
    if (!warns) return assert.deepEqual(events, [])
    assert.equal(events.length, 1)
    assert.equal(events[0].mode, shownMode)
  })
}

// --- mtime re-check on read ---

test("loadPool round-trips a non-ASCII label and type verbatim (UTF-8) beside an ASCII key", () => {
  const id = "zai-max-pool-unicode"
  writeRaw(id, JSON.stringify({ accounts: [{ label: "café-ключ", type: "план", apiKey: "key-uni-0001" }, { label: "", type: "", apiKey: "key-uni-0002" }] }))
  const pool = loadPool(id, { force: true })
  assert.deepEqual(pool.accounts, [
    { label: "café-ключ", type: "план", apiKey: "key-uni-0001", fileIndex: 0 },
    { label: "", type: "", apiKey: "key-uni-0002", fileIndex: 1 },
  ])
})

test("a cached (unchanged-mtime) read keeps entryCount, so the fail-fast detail still names the dropped entries", () => {
  const id = "zai-max-pool-cached-dropped"
  writeRaw(id, JSON.stringify({ accounts: [{ label: "a" }, { label: "b" }] }))
  const pool = loadPool(id)
  assert.equal(pool.entryCount, 2)
  loadPool(id) // second read short-circuits on the unchanged mtime
  assert.equal(pool.entryCount, 2)
  assert.equal(poolUnusableDetail(pool), "has 2 entries but none has a usable apiKey (a non-empty string); fix or re-derive it")
})

test("an epoch-mtime file is cached after its first load: the second non-forced read neither re-reads nor logs a reload", () => {
  const id = "zai-max-pool-epoch-cached"
  writeFileSync(poolPath(id), JSON.stringify({ accounts: [{ apiKey: "key-ec-0001" }] }))
  chmodSync(poolPath(id), 0o600)
  utimesSync(poolPath(id), new Date(0), new Date(0))
  loadPool(id)
  loadPool(id)
  assert.equal(eventsOf(id, "plugin_loaded").length, 1)
  assert.equal(eventsOf(id, "pool_reloaded").length, 0, "an unchanged epoch mtime is a cache hit")
})

test("plugin_loaded and pool_reloaded report the number of usable accounts, not the number of file entries", () => {
  const id = "zai-max-pool-usable-count"
  writeRaw(id, JSON.stringify({ accounts: [{ apiKey: "key-uc-0001" }, { label: "no-key" }, { apiKey: "key-uc-0002" }, { apiKey: "" }] }))
  loadPool(id, { force: true })
  loadPool(id, { force: true })
  const path = poolPath(id)
  assert.deepEqual(eventsOf(id, "plugin_loaded"), [{ event: "plugin_loaded", providerID: id, poolSize: 2, path }])
  assert.deepEqual(eventsOf(id, "pool_reloaded"), [{ event: "pool_reloaded", providerID: id, poolSize: 2, path }])
})

test("a pool whose first load hit a stat failure is announced (plugin_loaded, not pool_reloaded) on the first successful load", () => {
  const id = "zai-max-pool-announce-after-stat"
  const dir = join(work, "announce-after-stat")
  writeFileSync(dir, "a file where the accounts dir should be")
  withAccountsDir(dir, () => {
    loadPool(id, { force: true })
    assert.deepEqual(eventsOf(id, "plugin_loaded"), [])
    rmSync(dir)
    mkdirSync(dir)
    writeRaw(id, JSON.stringify({ accounts: [{ apiKey: "key-as-0001" }] }))
    loadPool(id, { force: true })
  })
  assert.deepEqual(eventsOf(id, "plugin_loaded"), [{ event: "plugin_loaded", providerID: id, poolSize: 1, path: join(dir, `zai-accounts-${id}.json`) }])
  assert.deepEqual(eventsOf(id, "pool_reloaded"), [])
})

test("loadPool keeps a custom label with no type, and a custom type with no label, from the file", () => {
  const id = "zai-max-pool-label-type"
  writeRaw(id, JSON.stringify({ accounts: [{ label: "only-label", apiKey: "key-lt-0001" }, { type: "max", apiKey: "key-lt-0002" }] }))
  const pool = loadPool(id, { force: true })
  assert.deepEqual(pool.accounts, [
    { label: "only-label", type: "plan", apiKey: "key-lt-0001", fileIndex: 0 },
    { label: "key-2", type: "max", apiKey: "key-lt-0002", fileIndex: 1 },
  ])
})

test("loadPool records entryCount as the number of file entries for a mixed pool (usable and dropped)", () => {
  const id = "zai-max-pool-mixed-count"
  writeRaw(id, JSON.stringify({ accounts: [{ apiKey: "key-mx-0001" }, { label: "no-key" }, { apiKey: "key-mx-0002" }, { apiKey: "" }, { apiKey: "key-mx-0003" }] }))
  const pool = loadPool(id, { force: true })
  assert.equal(pool.accounts.length, 3)
  assert.equal(pool.entryCount, 5, "entryCount counts every file entry, not the usable or the dropped ones")
  assert.deepEqual(eventsOf(id, "pool_entries_dropped").map((e) => e.droppedIndices), [[1, 3]])
})

test("an unreadable pool with an epoch-0 mtime is not cached: restoring the permissions applies on the next non-forced read", () => {
  assertNotRoot()
  const id = "zai-max-pool-eacces-epoch"
  writeFileSync(poolPath(id), JSON.stringify({ accounts: [{ apiKey: "key-ee-0001" }] }))
  utimesSync(poolPath(id), new Date(0), new Date(0))
  try {
    chmodSync(poolPath(id), 0o000)
    const pool = loadPool(id)
    assert.equal(pool.loadFailure?.code, "EACCES")
    assert.deepEqual(pool.accounts, [])
    chmodSync(poolPath(id), 0o600) // chmod does not move the mtime, which stays at epoch 0
    loadPool(id)
    assert.equal(pool.loadFailure, null, "the failed read was never cached against the epoch mtime")
    assert.deepEqual(pool.accounts.map((a) => a.apiKey), ["key-ee-0001"])
  } finally {
    chmodSync(poolPath(id), 0o600)
  }
})

test("loadPool short-circuits on unchanged mtime and re-reads when mtime moves", () => {
  const id = "zai-max-pool-mtime"
  // Same-Date mtime pinning: an identical Date input stores identical
  // nanoseconds on every platform, so statSync returns the identical value
  // both times (stat-to-stat equality is what the plugin's short-circuit
  // compares). Assertions are behavioral: content and logs, never raw
  // mtime floats (Linux ns storage makes Date round-trips float-inexact).
  const T = Date.now() + 60000
  writePool(id, [{ label: "one", apiKey: "mtime-key-000001" }])
  utimesSync(poolPath(id), new Date(T), new Date(T))
  const pool = loadPool(id)
  assert.equal(pool.accounts.length, 1)
  assert.equal(pool.accounts[0].apiKey, "mtime-key-000001")
  const announceCount = readLog().filter((l) => l.event === "plugin_loaded" && l.providerID === id).length

  // Swap the content while restoring the exact same mtime: the read path
  // must NOT re-parse (the cache still holds the old key).
  writeFileSync(poolPath(id), JSON.stringify({ accounts: [{ label: "two", apiKey: "mtime-key-000002" }] }))
  utimesSync(poolPath(id), new Date(T), new Date(T))
  loadPool(id)
  assert.equal(pool.accounts.length, 1, "unchanged mtime must short-circuit the re-read")
  assert.equal(pool.accounts[0].apiKey, "mtime-key-000001", "the cached key must be the pre-change one")
  assert.equal(
    readLog().filter((l) => l.event === "pool_reloaded" && l.providerID === id).length,
    0,
    "no pool_reloaded may be logged when the mtime is unchanged",
  )
  assert.ok(
    readLog().filter((l) => l.event === "plugin_loaded" && l.providerID === id).length === announceCount,
    "no re-announce on short-circuit",
  )

  // Move the mtime forward: the read path re-parses and logs pool_reloaded.
  utimesSync(poolPath(id), new Date(T + 5000), new Date(T + 5000))
  loadPool(id)
  assert.equal(pool.accounts.length, 1)
  assert.equal(pool.accounts[0].apiKey, "mtime-key-000002", "moved mtime must trigger the re-read")
  const reloads = readLog().filter((l) => l.event === "pool_reloaded" && l.providerID === id)
  assert.equal(reloads.length, 1)
  assert.equal(reloads[0].poolSize, 1)
  assert.ok(readLog().filter((l) => l.event === "plugin_loaded" && l.providerID === id).length === announceCount, "no re-announce on reload")
})

// --- fs.watch driven reload (condition-polled; no sleeps) ---

test("watchPool reloads the pool when the file changes on disk", async () => {
  const id = "zai-max-pool-watch"
  writePool(id, [{ label: "w1", apiKey: "watch-key-000001" }])
  loadPool(id)
  watchPool(id)

  writePool(id, [{ label: "w1", apiKey: "watch-key-000001" }, { label: "w2", apiKey: "watch-key-000002" }], 1)

  // Condition polling with periodic rewrites: macOS FSEvents can drop or
  // delay the FIRST change event after a watcher installs, so each rewrite
  // during the poll gives the watcher a fresh event; the mtime re-check on
  // read (the plugin's safety net) makes every forced reload cheap. The
  // contract under test is event-driven reload - a reloaded pool within a
  // bounded window, no restart, no periodic timers in the plugin.
  let pool
  for (let i = 0; i < 3000; i++) {
    pool = getPool(id)
    if (pool.accounts.length === 2) break
    if (i % 200 === 0) writePool(id, [{ label: "w1", apiKey: "watch-key-000001" }, { label: "w2", apiKey: "watch-key-000002" }], 1)
    await new Promise((r) => setTimeout(r, 1))
  }
  assert.equal(pool.accounts.length, 2, "fs.watch must trigger the reload")
  const reload = readLog().filter((l) => l.event === "pool_reloaded" && l.providerID === id)
  assert.ok(reload.length >= 1, `pool_reloaded must be logged, saw: ${JSON.stringify(readLog().map((l) => l.event))}`)
})

test("watchPool handles a missing directory (no pool provisioned yet) without throwing", () => {
  withAccountsDir(join(work, "does-not-exist"), () => assert.doesNotThrow(() => watchPool("zai-max-pool-nowhere")))
  assert.equal(watchFailures("zai-max-pool-nowhere").length, 0, "the documented not-provisioned case stays quiet")
})

// --- discovery ---

test("discoverPoolProviders finds zai-accounts-<provider>.json files and derives provider ids", () => {
  mkdirSync(join(work, "discovery"), { recursive: true })
  const found = withAccountsDir(join(work, "discovery"), () => {
    writePool("zai-max-disc-1", [{ label: "d", apiKey: "disc-key-000001" }])
    writePool("zai-max-disc-2", [{ label: "d", apiKey: "disc-key-000002" }])
    writeFileSync(join(work, "discovery", "zai-accounts.json"), "{}") // legacy v1 file: not a v2 pool
    writeFileSync(join(work, "discovery", "unrelated.json"), "{}")
    return discoverPoolProviders("zai-max-")
  })
  assert.deepEqual(found.sort(), ["zai-max-disc-1", "zai-max-disc-2"])
})

test("discoverPoolProviders on a missing directory returns []", () => {
  withAccountsDir(join(work, "never-created"), () => assert.deepEqual(discoverPoolProviders("zai-max-"), []))
  assert.equal(readLog().filter((l) => l.event === "pool_discovery_failed" && l.dir === join(work, "never-created")).length, 0, "ENOENT stays quiet")
})

// --- path derivation ---

test("poolPath derives <dir>/zai-accounts-<providerID>.json", () => {
  assert.equal(poolPath("zai-max-brim"), join(work, "zai-accounts-zai-max-brim.json"))
  assert.equal(pathOf("zai-max-brim"), poolPath("zai-max-brim"))
})

test("ssmCommand names the provider-specific parameter", () => {
  assert.equal(ssmCommand("zai-max-brim"), "aws ssm get-parameter --name /brimcapitalgroup/zai-max-brim/api-key --with-decryption")
})

// --- per-provider isolation of pool state ---

test("pool state is isolated per provider: cooldowns and disables in one never touch another", () => {
  const a = getPool("zai-max-iso-a")
  const b = getPool("zai-max-iso-b")
  a.accounts = [{ apiKey: "iso-a-key-000001" }, { apiKey: "iso-a-key-000002" }]
  b.accounts = [{ apiKey: "iso-b-key-000001" }]
  cooldown(a, 0, 60000)
  disable(a, 1)
  assert.deepEqual([...b.disabled], [], "provider B disabled set must stay empty")
  assert.equal(b.limitedUntil.size, 0, "provider B cooldowns must stay empty")
  assert.equal(b.active, 0)
})

// --- load-failure classification (corrupt / unreadable / invalid-shape) ---

function rawLogLinesFor(id) {
  return readFileSync(LOG, "utf-8").split("\n").filter((l) => l.includes(`"providerID":"${id}"`))
}

function writeRaw(id, text) {
  const path = poolPath(id)
  writeFileSync(path, text)
  chmodSync(path, 0o600)
  utimesSync(path, new Date(), new Date(Date.now() + 90000))
}

function poolLoadFailureLog(id) {
  return readLog().find((l) => l.event === "request_error" && l.scope === "pool_load" && l.providerID === id)
}

test("corrupt pool JSON: classified corrupt, empty pool, and the log never carries the parser message or file content", () => {
  const id = "zai-max-pool-broken"
  const bad = "key-leak-0001 is not json"
  let parserMessage
  try {
    JSON.parse(bad)
  } catch (err) {
    parserMessage = err.message
  }
  assert.ok(parserMessage, "the fixture must be invalid JSON")
  writeRaw(id, bad)
  const pool = loadPool(id, { force: true })
  assert.deepEqual(pool.accounts, [])
  assert.equal(pool.loadFailure?.kind, "corrupt")
  assert.equal(pool.loadFailure?.detail, "not valid JSON")
  assert.equal(poolUnusableDetail(pool), "is corrupt (not valid JSON); fix or re-derive it")
  const line = poolLoadFailureLog(id)
  assert.ok(line, `pool_load failure must be logged, saw: ${JSON.stringify(readLog().map((l) => l.event))}`)
  assert.equal(line.cause, "corrupt")
  assert.equal(line.detail, "not valid JSON")
  assert.equal(line.path, poolPath(id))
  const { ts, ...whole } = line
  assert.ok(ts, "every log line carries a timestamp")
  assert.deepEqual(whole, { event: "request_error", providerID: id, scope: "pool_load", cause: "corrupt", detail: "not valid JSON", path: poolPath(id) })
  assert.equal("error" in line, false, "the raw parser message field must be gone from the log line")
  const lines = rawLogLinesFor(id)
  assert.ok(lines.length > 0, "the leak check is vacuous without this provider's log lines")
  const text = lines.join("\n")
  assert.ok(!text.includes(parserMessage), `log leaked the JSON.parse message: ${parserMessage}`)
  assert.ok(!text.includes("key-leak-0001"), "log leaked file content")
})

test("unreadable pool (path is a directory, EISDIR): classified unreadable with the errno code", () => {
  const id = "zai-max-pool-eisdir"
  mkdirSync(poolPath(id))
  const pool = loadPool(id, { force: true })
  assert.deepEqual(pool.accounts, [])
  assert.equal(pool.loadFailure?.kind, "unreadable")
  assert.equal(pool.loadFailure?.code, "EISDIR")
  const expected = errorMessageOf(() => readFileSync(poolPath(id), "utf-8"))
  assert.match(expected, /EISDIR/)
  assert.equal(pool.loadFailure?.detail, expected)
  assert.equal(poolUnusableDetail(pool), `is unreadable (${expected}); check the path and its permissions`)
  const line = poolLoadFailureLog(id)
  assert.ok(line, "pool_load failure must be logged")
  assert.equal(line.cause, "unreadable")
  assert.equal(line.code, "EISDIR")
  assert.equal(line.detail, expected)
})

// A stat failure other than ENOENT is a real, named cause. Each case builds a
// directory layout that makes stat(poolPath) fail with a specific errno.
const STAT_FAILURES = [
  {
    code: "ENOTDIR",
    prepare(dir) {
      writeFileSync(dir, "x") // the accounts dir is a file
      return () => {}
    },
  },
  {
    code: "EACCES",
    prepare(dir) {
      mkdirSync(dir)
      chmodSync(dir, 0o000) // no search permission on the accounts dir
      return () => chmodSync(dir, 0o700)
    },
  },
]

for (const { code, prepare } of STAT_FAILURES) {
  test(`a stat failure other than ENOENT (${code}) is unreadable, not 'file missing'`, () => {
    assertNotRoot()
    const id = `zai-max-pool-stat-${code.toLowerCase()}`
    const dir = join(work, `stat-${code.toLowerCase()}`)
    const restore = prepare(dir)
    try {
      withAccountsDir(dir, () => {
        const pool = loadPool(id, { force: true })
        assert.deepEqual(pool.accounts, [])
        assert.equal(pool.loadFailure?.kind, "unreadable")
        assert.equal(pool.loadFailure?.code, code)
        const expected = errorMessageOf(() => statSync(poolPath(id)))
        assert.match(expected, new RegExp(code))
        assert.equal(pool.loadFailure?.detail, expected)
        assert.equal(poolUnusableDetail(pool), `is unreadable (${expected}); check the path and its permissions`)
        const line = poolLoadFailureLog(id)
        assert.ok(line, "stat failure must be logged")
        const { ts, ...whole } = line
        assert.ok(ts)
        assert.deepEqual(whole, { event: "request_error", providerID: id, scope: "pool_load", cause: "unreadable", code, detail: expected, path: poolPath(id) })
        assert.equal(fileMissingLines(id).length, 0, "a stat failure is never reported as 'file missing'")
      })
    } finally {
      restore()
    }
  })
}

for (const [name, text] of [
  ["accounts is not an array", '{"accounts":"nope"}'],
  ["no accounts key", '{"keys":[]}'],
  ["scalar", "42"],
  ["null", "null"],
]) {
  test(`invalid-shape pool (${name}): classified invalid-shape and logged`, () => {
    const id = `zai-max-pool-shape-${name.replace(/[^a-z]/g, "")}`
    writeRaw(id, text)
    const pool = loadPool(id, { force: true })
    assert.deepEqual(pool.accounts, [])
    assert.equal(pool.loadFailure?.kind, "invalid-shape")
    assert.equal(pool.loadFailure?.detail, SHAPE_TEXT)
    assert.equal(poolUnusableDetail(pool), `has an invalid shape (${SHAPE_TEXT}); fix or re-derive it`)
    const line = poolLoadFailureLog(id)
    assert.ok(line, "invalid shape must be logged, not silent")
    assert.equal(line.cause, "invalid-shape")
  })
}

test("an empty accounts array is a valid shape: no load failure (genuinely empty)", () => {
  const id = "zai-max-pool-emptylist"
  writeRaw(id, '{"accounts":[]}')
  const pool = loadPool(id, { force: true })
  assert.equal(pool.loadFailure, null)
  assert.equal(poolLoadFailureLog(id), undefined)
})

test("loadFailure is null for a missing file and reset on every load once the file is fixed", () => {
  const id = "zai-max-pool-heal"
  assert.equal(loadPool(id, { force: true }).loadFailure, null, "missing file is not a load failure")
  writeRaw(id, "{not json")
  assert.equal(loadPool(id, { force: true }).loadFailure?.kind, "corrupt")
  writeRaw(id, JSON.stringify({ accounts: [{ label: "ok", apiKey: "key-heal-0001" }] }))
  const pool = loadPool(id, { force: true })
  assert.equal(pool.loadFailure, null)
  assert.equal(pool.accounts.length, 1)
  rmSync(poolPath(id))
  assert.equal(loadPool(id, { force: true }).loadFailure, null)
})

test("exactly one entry lacking a usable apiKey is reported as 1 entries with no usable apiKey, never 'missing or empty'", () => {
  const id = "zai-max-pool-one-unusable"
  writeRaw(id, JSON.stringify({ accounts: [{ label: "only", apiKey: "" }] }))
  const pool = loadPool(id, { force: true })
  assert.equal(pool.entryCount, 1)
  assert.equal(pool.accounts.length, 0)
  assert.equal(poolUnusableDetail(pool), "has 1 entries but none has a usable apiKey (a non-empty string); fix or re-derive it")
  assert.notEqual(poolUnusableDetail(pool), "is missing or empty")
  const events = droppedEvents(id)
  assert.equal(events.length, 1)
  assert.equal(events[0].droppedCount, 1)
  assert.deepEqual(events[0].droppedIndices, [0])
})

test("the missing-file branch resets a corrupt classification: no loadFailure, 'missing or empty'", () => {
  const id = "zai-max-pool-reset-corrupt"
  writeRaw(id, "{not json")
  const pool = loadPool(id, { force: true })
  assert.equal(pool.loadFailure?.kind, "corrupt")
  rmSync(poolPath(id))
  loadPool(id, { force: true })
  assert.equal(pool.loadFailure, null)
  assert.equal(poolUnusableDetail(pool), "is missing or empty")
})

test("the missing-file branch resets entryCount from a dropped-entries pool", () => {
  const id = "zai-max-pool-reset-entries"
  writeRaw(id, JSON.stringify({ accounts: [{ label: "a" }, { label: "b" }] }))
  const pool = loadPool(id, { force: true })
  assert.equal(pool.entryCount, 2)
  assert.equal(poolUnusableDetail(pool), "has 2 entries but none has a usable apiKey (a non-empty string); fix or re-derive it")
  rmSync(poolPath(id))
  loadPool(id, { force: true })
  assert.equal(pool.entryCount, 0)
  assert.equal(poolUnusableDetail(pool), "is missing or empty")
})

test("a non-ENOENT stat failure on a LOADED pool clears accounts and mtime and classifies unreadable", () => {
  const id = "zai-max-pool-loaded-enotdir"
  const sub = join(work, "loaded-enotdir")
  mkdirSync(sub)
  withAccountsDir(sub, () => {
    writeRaw(id, JSON.stringify({ accounts: [{ label: "ok", apiKey: "key-ld-0001" }, { label: "two", apiKey: "key-ld-0002" }] }))
    const pool = loadPool(id, { force: true })
    assert.equal(pool.accounts.length, 2)
    assert.ok(pool.mtimeMs > 0)
    pool.active = 1
    rmSync(sub, { recursive: true })
    writeFileSync(sub, "now a file")
    loadPool(id)
    assert.deepEqual(pool.accounts, [])
    assert.equal(pool.mtimeMs, 0)
    assert.equal(pool.loadFailure?.kind, "unreadable")
    assert.equal(pool.loadFailure?.code, "ENOTDIR")
    assert.equal(pool.active, 1, "a stat failure does not reset the rotation cursor (the next successful load clamps it)")
  })
})

test("a stat failure on a loaded all-dropped pool resets entryCount and reports the unreadable cause", () => {
  const id = "zai-max-pool-alldropped-enotdir"
  const sub = join(work, "alldropped-enotdir")
  mkdirSync(sub)
  withAccountsDir(sub, () => {
    writeRaw(id, JSON.stringify({ accounts: [{ label: "a" }, { label: "b" }] }))
    const pool = loadPool(id, { force: true })
    assert.equal(pool.entryCount, 2)
    assert.equal(poolUnusableDetail(pool), "has 2 entries but none has a usable apiKey (a non-empty string); fix or re-derive it")
    rmSync(sub, { recursive: true })
    writeFileSync(sub, "now a file")
    loadPool(id)
    assert.equal(pool.entryCount, 0)
    assert.equal(pool.loadFailure?.code, "ENOTDIR")
    const expected = errorMessageOf(() => statSync(poolPath(id)))
    assert.equal(poolUnusableDetail(pool), `is unreadable (${expected}); check the path and its permissions`)
  })
})

// --- read failures are retried; parse failures stay cached against the mtime ---

function assertNotRoot() {
  assert.notEqual(process.getuid(), 0, "precondition: root reads through chmod 000, so this test cannot prove anything as root")
}

test("a read failure (EACCES) is not cached against the mtime: fixing permissions applies on the next read", () => {
  assertNotRoot()
  const id = "zai-max-pool-eacces"
  const T = Date.now() + 120000
  writeRaw(id, JSON.stringify({ accounts: [{ label: "ok", apiKey: "key-ea-0001" }] }))
  utimesSync(poolPath(id), new Date(T), new Date(T))
  try {
    chmodSync(poolPath(id), 0o000)
    const pool = loadPool(id)
    assert.deepEqual(pool.accounts, [])
    assert.equal(pool.loadFailure?.kind, "unreadable")
    assert.equal(pool.loadFailure?.code, "EACCES")
    assert.equal(pool.mtimeMs, 0, "an unreadable file must not be cached against its mtime")

    chmodSync(poolPath(id), 0o600) // chmod does not move the mtime
    loadPool(id)
    assert.equal(pool.loadFailure, null)
    assert.deepEqual(pool.accounts.map((a) => a.apiKey), ["key-ea-0001"])
  } finally {
    chmodSync(poolPath(id), 0o600)
  }
})

test("a pool loaded OK then force-reloaded while unreadable drops the stale mtime: a chmod restore applies without a force", () => {
  assertNotRoot()
  const id = "zai-max-pool-eacces-reload"
  const T = Date.now() + 130000
  writeRaw(id, JSON.stringify({ accounts: [{ label: "ok", apiKey: "key-er-0001" }] }))
  utimesSync(poolPath(id), new Date(T), new Date(T))
  const pool = loadPool(id)
  assert.deepEqual(pool.accounts.map((a) => a.apiKey), ["key-er-0001"])
  assert.ok(pool.mtimeMs > 0, "the good load caches the mtime")
  try {
    chmodSync(poolPath(id), 0o000)
    loadPool(id, { force: true }) // a watch event while the file is unreadable
    assert.equal(pool.loadFailure?.kind, "unreadable")
    assert.deepEqual(pool.accounts, [])
    assert.equal(pool.mtimeMs, 0, "the previously cached mtime must be dropped")

    chmodSync(poolPath(id), 0o600) // mtime untouched
    loadPool(id)
    assert.equal(pool.loadFailure, null)
    assert.deepEqual(pool.accounts.map((a) => a.apiKey), ["key-er-0001"])
  } finally {
    chmodSync(poolPath(id), 0o600)
  }
})

// --- the file-missing branch of loadPool ---

function fileMissingLines(id) {
  return readLog().filter((l) => l.event === "pool_reloaded" && l.providerID === id && l.reason === "file missing")
}

test("a pool whose file is deleted is emptied, its mtime reset, and 'file missing' is logged", () => {
  const id = "zai-max-pool-deleted"
  writeRaw(id, JSON.stringify({ accounts: [{ label: "ok", apiKey: "key-dl-0001" }] }))
  const pool = loadPool(id)
  assert.equal(pool.accounts.length, 1)
  assert.ok(pool.mtimeMs > 0)
  assert.equal(fileMissingLines(id).length, 0)
  rmSync(poolPath(id))
  loadPool(id)
  assert.deepEqual(pool.accounts, [])
  assert.equal(pool.mtimeMs, 0)
  const lines = fileMissingLines(id)
  assert.equal(lines.length, 1)
  assert.equal(lines[0].poolSize, 0)
  assert.equal(lines[0].path, poolPath(id))
  loadPool(id)
  assert.equal(fileMissingLines(id).length, 1, "an already-empty unforced missing pool stays quiet")
})

test("a forced load of a never-existing file still logs 'file missing'", () => {
  const id = "zai-max-pool-never"
  loadPool(id, { force: true })
  assert.equal(fileMissingLines(id).length, 1)
})

test("a file restored with the identical mtime after deletion is re-read (the missing branch reset the cached mtime)", () => {
  const id = "zai-max-pool-restored"
  const T = Date.now() + 140000
  writeRaw(id, JSON.stringify({ accounts: [{ label: "old", apiKey: "key-rs-0001" }] }))
  utimesSync(poolPath(id), new Date(T), new Date(T))
  const pool = loadPool(id)
  assert.deepEqual(pool.accounts.map((a) => a.apiKey), ["key-rs-0001"])
  rmSync(poolPath(id))
  loadPool(id)
  assert.deepEqual(pool.accounts, [])
  writeFileSync(poolPath(id), JSON.stringify({ accounts: [{ label: "new", apiKey: "key-rs-0002" }] }))
  chmodSync(poolPath(id), 0o600)
  utimesSync(poolPath(id), new Date(T), new Date(T))
  loadPool(id)
  assert.deepEqual(pool.accounts.map((a) => a.apiKey), ["key-rs-0002"])
})

for (const [kind, badText] of [
  ["corrupt", "{not json"],
  ["invalid-shape", '{"accounts":"nope"}'],
]) {
  test(`a ${kind} file stays cached against its mtime (no re-read until it changes)`, () => {
    const id = `zai-max-pool-${kind}-cached`
    const T = Date.now() + 150000
    writeRaw(id, badText)
    utimesSync(poolPath(id), new Date(T), new Date(T))
    const pool = loadPool(id)
    assert.equal(pool.loadFailure?.kind, kind)
    writeFileSync(poolPath(id), JSON.stringify({ accounts: [{ apiKey: "key-cc-0001" }] }))
    utimesSync(poolPath(id), new Date(T), new Date(T))
    loadPool(id)
    assert.equal(pool.loadFailure?.kind, kind, "unchanged mtime short-circuits the re-read")
    utimesSync(poolPath(id), new Date(T + 5000), new Date(T + 5000))
    loadPool(id)
    assert.equal(pool.loadFailure, null)
    assert.equal(pool.accounts.length, 1)
  })
}

// --- dropped entries are observable ---

function droppedEvents(id) {
  return readLog().filter((l) => l.event === "pool_entries_dropped" && l.providerID === id)
}

test("entries without a usable apiKey are dropped loudly: exact indices, count, reason, no key material", () => {
  const id = "zai-max-pool-drop"
  writeRaw(
    id,
    JSON.stringify({ accounts: [{ label: "ok", apiKey: "key-ok-0001" }, { label: "empty", apiKey: "" }, { label: "wrong", apiKey: 42 }, null, { label: "no-key" }] }),
  )
  const pool = loadPool(id, { force: true })
  assert.deepEqual(pool.accounts.map((a) => a.apiKey), ["key-ok-0001"])
  const events = droppedEvents(id)
  assert.equal(events.length, 1)
  assert.equal(events[0].droppedCount, 4)
  assert.deepEqual(events[0].droppedIndices, [1, 2, 3, 4])
  assert.equal(events[0].reason, "missing-or-empty-string-apiKey")
  assert.equal(events[0].path, poolPath(id))
  assert.ok(!JSON.stringify(events[0]).includes("key-ok-0001"), "dropped event must carry no key material")

  loadPool(id, { force: true })
  assert.equal(droppedEvents(id).length, 2, "the event fires on every load where entries were dropped")
})

test("a single dropped entry among good ones logs exactly one event with count 1 and its file index", () => {
  const id = "zai-max-pool-drop-one"
  writeRaw(id, JSON.stringify({ accounts: [{ apiKey: "key-ok-0001" }, { label: "no-key" }] }))
  const pool = loadPool(id, { force: true })
  assert.deepEqual(pool.accounts.map((a) => a.apiKey), ["key-ok-0001"])
  const events = droppedEvents(id)
  assert.equal(events.length, 1)
  assert.equal(events[0].droppedCount, 1)
  assert.deepEqual(events[0].droppedIndices, [1])
})

test("no pool_entries_dropped event when every entry is usable", () => {
  const id = "zai-max-pool-nodrop"
  writeRaw(id, JSON.stringify({ accounts: [{ apiKey: "key-nd-0001" }, { apiKey: "key-nd-0002" }] }))
  loadPool(id, { force: true })
  assert.equal(droppedEvents(id).length, 0)
})

test("a pool whose every entry is dropped is an empty pool and logs the dropped indices", () => {
  const id = "zai-max-pool-alldrop"
  writeRaw(id, JSON.stringify({ accounts: [{ label: "a" }, { label: "b", apiKey: "" }] }))
  const pool = loadPool(id, { force: true })
  assert.deepEqual(pool.accounts, [])
  assert.equal(pool.loadFailure, null, "valid shape is not a load failure")
  const events = droppedEvents(id)
  assert.equal(events.length, 1)
  assert.deepEqual(events[0].droppedIndices, [0, 1])
})

// --- watcher setup failures ---

function watchFailures(id) {
  return readLog().filter((l) => l.event === "pool_watch_failed" && l.providerID === id)
}

function failingWatch(code, message) {
  return () => {
    throw Object.assign(new Error(message), { code })
  }
}

test("watchPool: a non-ENOENT watcher failure is logged loudly once per provider+code", () => {
  const id = "zai-max-watch-emfile"
  const watchFn = failingWatch("EMFILE", "too many open files, watch")
  assert.doesNotThrow(() => watchPool(id, { watchFn }))
  watchPool(id, { watchFn })
  watchPool(id, { watchFn })
  const events = watchFailures(id)
  assert.equal(events.length, 1, "memoized: not logged on every request")
  assert.equal(events[0].code, "EMFILE")
  assert.equal(events[0].dir, work)
  assert.match(events[0].error, /too many open files/)
  assert.equal(
    events[0].remediation,
    "live fs.watch reload is off for this provider; the mtime re-check on every read still applies, so edits are picked up on the next request. Fix the cause (permissions, watcher limits) and restart to re-enable live reload",
  )

  watchPool(id, { watchFn: failingWatch("EACCES", "permission denied, watch") })
  assert.equal(watchFailures(id).length, 2, "a different code is a different failure and logs again")

  const other = "zai-max-watch-emfile-other"
  watchPool(other, { watchFn })
  assert.equal(watchFailures(other).length, 1, "the memo is per provider: the same code on another provider logs independently")
  assert.equal(watchFailures(id).length, 2)
})

test("watchPool: an error without a code is logged with code UNKNOWN", () => {
  const id = "zai-max-watch-nocode"
  watchPool(id, {
    watchFn: () => {
      throw new Error("boom without errno")
    },
  })
  const events = watchFailures(id)
  assert.equal(events.length, 1)
  assert.equal(events[0].code, "UNKNOWN")
  assert.equal(events[0].error, "boom without errno")
})

test("watchPool: ENOENT (directory not provisioned yet) stays quiet, injected and real", () => {
  const id = "zai-max-watch-enoent"
  watchPool(id, { watchFn: failingWatch("ENOENT", "no such file or directory, watch") })
  withAccountsDir(join(work, "does-not-exist"), () => watchPool(id))
  assert.equal(watchFailures(id).length, 0)
})

test("disposeWatchers clears the watch-failure memo so the next setup logs again", () => {
  const id = "zai-max-watch-memo"
  const watchFn = failingWatch("EMFILE", "too many open files, watch")
  watchPool(id, { watchFn })
  disposeWatchers()
  watchPool(id, { watchFn })
  assert.equal(watchFailures(id).length, 2)
})

test("disposeWatchers forgets closed watchers: the next watchPool creates and later closes a NEW watcher", () => {
  const id = "zai-max-watch-forget"
  const created = []
  const watchFn = () => {
    const w = { closed: 0, unref() {}, close() { this.closed += 1 } }
    created.push(w)
    return w
  }
  watchPool(id, { watchFn })
  assert.equal(created.length, 1)
  watchPool(id, { watchFn })
  assert.equal(created.length, 1, "a live watcher is never duplicated")
  disposeWatchers()
  assert.equal(created[0].closed, 1, "dispose closes the watcher exactly once")
  watchPool(id, { watchFn })
  assert.equal(created.length, 2, "after dispose a fresh watcher must be created")
  disposeWatchers()
  assert.equal(created[0].closed, 1, "the first watcher is not closed again")
  assert.equal(created[1].closed, 1)
})

test("disposeWatchers logs a close failure and still closes every other watcher", () => {
  const closed = []
  const fakeWatch = (name, closeBehavior) => () => ({
    unref() {},
    close() {
      closeBehavior(name)
    },
  })
  watchPool("zai-max-close-bad", {
    watchFn: fakeWatch("bad", () => {
      throw new Error("close exploded")
    }),
  })
  watchPool("zai-max-close-good", { watchFn: fakeWatch("good", (n) => closed.push(n)) })
  assert.doesNotThrow(() => disposeWatchers())
  assert.deepEqual(closed, ["good"], "the watcher after the failing one must still be closed")
  const line = readLog().find((l) => l.event === "pool_watcher_close_failed" && l.providerID === "zai-max-close-bad")
  assert.ok(line, "close failure must be logged")
  assert.equal(line.error, "close exploded")
})

// --- fresh pool state, cache boundaries, clamp, announce, perms ---

test("getPool seeds a fresh, isolated, unloaded pool", () => {
  const pool = getPool("zai-max-pool-fresh")
  assert.equal(pool.providerID, "zai-max-pool-fresh")
  assert.deepEqual(pool.accounts, [])
  assert.equal(pool.active, 0)
  assert.equal(pool.mtimeMs, 0)
  assert.equal(pool.announced, false)
  assert.equal(pool.loadedAt, 0)
  assert.equal(pool.loadFailure, null)
  assert.equal(pool.entryCount, 0)
  assert.equal(getPool("zai-max-pool-fresh"), pool, "the registry returns the same pool on every call")
})

test("a file whose mtime is the epoch is still read on the first non-forced load (loadedAt guards the cache)", () => {
  const id = "zai-max-pool-epoch"
  writeFileSync(poolPath(id), JSON.stringify({ accounts: [{ apiKey: "key-ep-0001" }] }))
  chmodSync(poolPath(id), 0o600)
  utimesSync(poolPath(id), new Date(0), new Date(0))
  const pool = loadPool(id)
  assert.deepEqual(pool.accounts.map((a) => a.apiKey), ["key-ep-0001"])
})

test("a file whose mtime moved BACKWARDS is re-read (the cache compares for equality, not ordering)", () => {
  const id = "zai-max-pool-older"
  const T = Date.now() + 160000
  writeRaw(id, JSON.stringify({ accounts: [{ apiKey: "key-new-0001" }] }))
  utimesSync(poolPath(id), new Date(T), new Date(T))
  const pool = loadPool(id)
  assert.deepEqual(pool.accounts.map((a) => a.apiKey), ["key-new-0001"])
  writeFileSync(poolPath(id), JSON.stringify({ accounts: [{ apiKey: "key-old-0001" }] }))
  utimesSync(poolPath(id), new Date(T - 100000), new Date(T - 100000))
  loadPool(id)
  assert.deepEqual(pool.accounts.map((a) => a.apiKey), ["key-old-0001"])
})

test("a reload clamps an out-of-range active index back to 0 and keeps an in-range one", () => {
  const id = "zai-max-pool-clamp"
  writeRaw(id, JSON.stringify({ accounts: [{ apiKey: "key-cl-0001" }, { apiKey: "key-cl-0002" }] }))
  const pool = loadPool(id, { force: true })
  pool.active = 1
  loadPool(id, { force: true })
  assert.equal(pool.active, 1, "an in-range active index survives a reload")
  pool.active = 2
  loadPool(id, { force: true })
  assert.equal(pool.active, 0, "active === accounts.length is out of range")
  pool.active = 7
  loadPool(id, { force: true })
  assert.equal(pool.active, 0)
})

test("loadPool with announce:false stays quiet on first load but still marks the pool announced", () => {
  const id = "zai-max-pool-quiet"
  writeRaw(id, JSON.stringify({ accounts: [{ apiKey: "key-qt-0001" }] }))
  const pool = loadPool(id, { force: true, announce: false })
  assert.equal(readLog().filter((l) => l.event === "plugin_loaded" && l.providerID === id).length, 0)
  assert.equal(pool.announced, true)
  loadPool(id, { force: true })
  assert.equal(readLog().filter((l) => l.event === "plugin_loaded" && l.providerID === id).length, 0, "an announced pool is never announced later")
  const reload = readLog().find((l) => l.event === "pool_reloaded" && l.providerID === id)
  assert.ok(reload, "the second load is a reload")
  assert.equal(reload.poolSize, 1)
  assert.equal(reload.path, poolPath(id))
  loadPool(id, { force: true, announce: false })
  assert.equal(reloadCount(id), 2, "announce:false only silences the first announce, never a pool_reloaded")
})

for (const [label, mode, shown] of [
  ["group-readable", 0o640, "0640"],
  ["other-readable", 0o604, "0604"],
]) {
  test(`loadPool warns for a ${label} pool (${shown}) and reports the exact mode`, () => {
    const id = `zai-max-pool-perm-${label}`
    writePool(id, [{ apiKey: "perm-key-000002" }])
    chmodSync(poolPath(id), mode)
    loadPool(id, { force: true })
    const warns = readLog().filter((l) => l.event === "pool_perms_warning" && l.providerID === id)
    assert.equal(warns.length, 1)
    assert.equal(warns[0].mode, shown)
  })
}

// --- perms audit and announce run on every load, failure or not ---

function eventsOf(id, event) {
  return readLog()
    .filter((l) => l.event === event && l.providerID === id)
    .map(({ ts, ...rest }) => rest)
}

test("a 0644 pool warns on EVERY forced load, not just the first", () => {
  const id = "zai-max-pool-perms-twice"
  writePool(id, [{ apiKey: "perm-key-000003" }])
  chmodSync(poolPath(id), 0o644)
  loadPool(id, { force: true })
  loadPool(id, { force: true })
  const warns = eventsOf(id, "pool_perms_warning")
  assert.equal(warns.length, 2)
  assert.deepEqual(warns[1], { event: "pool_perms_warning", providerID: id, path: poolPath(id), mode: "0644", detail: "pool file permissions are looser than 0600; tighten with chmod 600" })
})

for (const [kind, text] of [
  ["corrupt", "{not json"],
  ["invalid-shape", '{"accounts":"nope"}'],
]) {
  test(`a loose-permission ${kind} file still warns about its permissions`, () => {
    const id = `zai-max-pool-perms-${kind}`
    writeRaw(id, text)
    chmodSync(poolPath(id), 0o644)
    const pool = loadPool(id, { force: true })
    assert.equal(pool.loadFailure?.kind, kind)
    const warns = eventsOf(id, "pool_perms_warning")
    assert.equal(warns.length, 1)
    assert.equal(warns[0].mode, "0644")
  })
}

test("an unreadable READ still audits permissions: a directory at the pool path (0755) warns", () => {
  const id = "zai-max-pool-perms-eisdir"
  mkdirSync(poolPath(id))
  chmodSync(poolPath(id), 0o755)
  const pool = loadPool(id, { force: true })
  assert.equal(pool.loadFailure?.kind, "unreadable")
  const warns = eventsOf(id, "pool_perms_warning")
  assert.equal(warns.length, 1)
  assert.equal(warns[0].mode, "0755")
})

// The unreadable case through a chmod-000 FILE cannot carry loose perms (mode
// 0000 has no group/other bits), so a directory at the path is the
// deterministic unreadable-read case that can.
const ANNOUNCE_CASES = [
  { name: "corrupt", seed: (id) => writeRaw(id, "{not json") },
  { name: "invalid-shape", seed: (id) => writeRaw(id, '{"accounts":"nope"}') },
  { name: "unreadable (EISDIR)", seed: (id) => mkdirSync(poolPath(id)) },
]

for (const { name, seed } of ANNOUNCE_CASES) {
  test(`a ${name} pool is announced on first load and logged as reloaded on the next, both with poolSize 0`, () => {
    const id = `zai-max-pool-announce-${name.replace(/[^a-z]/g, "")}`
    seed(id)
    loadPool(id, { force: true })
    assert.deepEqual(eventsOf(id, "plugin_loaded"), [{ event: "plugin_loaded", providerID: id, poolSize: 0, path: poolPath(id) }])
    assert.deepEqual(eventsOf(id, "pool_reloaded"), [])
    loadPool(id, { force: true })
    assert.equal(eventsOf(id, "plugin_loaded").length, 1, "announced exactly once")
    assert.deepEqual(eventsOf(id, "pool_reloaded"), [{ event: "pool_reloaded", providerID: id, poolSize: 0, path: poolPath(id) }])
  })
}

// --- injected watcher: event filtering, debounce, forced reload, unref, dispose ---

function capturingWatch() {
  const w = {
    unrefs: 0,
    closed: 0,
    unref() {
      this.unrefs += 1
    },
    close() {
      this.closed += 1
    },
  }
  return { w, watchFn: (dir, cb) => ((w.dir = dir), (w.cb = cb), w) }
}

function reloadCount(id) {
  return readLog().filter((l) => l.event === "pool_reloaded" && l.providerID === id).length
}

test("watch events: other files are ignored, a null filename and the pool file reload (forced), bursts collapse, dispose cancels the pending reload", () => {
  const id = "zai-max-watch-events"
  writeRaw(id, JSON.stringify({ accounts: [{ apiKey: "key-we-0001" }] }))
  loadPool(id, { force: true })
  const { w, watchFn } = capturingWatch()
  watchPool(id, { watchFn })
  assert.equal(w.dir, work, "the parent directory is the watch target")
  assert.equal(w.unrefs, 1, "the watcher must not keep the process alive")
  const file = basename(poolPath(id))
  const base = reloadCount(id)
  mock.timers.enable({ apis: ["setTimeout"] })
  try {
    for (const other of ["", "unrelated.json", "zai-accounts-other-provider.json", `${file}.bak`, `${file}~`, `x${file}`, file.slice(0, -".json".length)]) {
      w.cb("change", other)
      mock.timers.tick(50)
      assert.equal(reloadCount(id), base, `an event for ${other} must not reload (exact pool-file name only)`)
    }

    w.cb("change", file)
    w.cb("change", file)
    mock.timers.tick(49)
    assert.equal(reloadCount(id), base, "the debounce window is a full 50ms: nothing reloads at 49ms")
    mock.timers.tick(1)
    assert.equal(reloadCount(id), base + 1, "a burst collapses into one reload, forced even though the mtime did not move")

    w.cb("rename", null)
    mock.timers.tick(50)
    assert.equal(reloadCount(id), base + 2, "a null filename reloads unconditionally")

    w.cb("change", file)
    disposeWatchers()
    mock.timers.tick(50)
    assert.equal(reloadCount(id), base + 2, "dispose cancels a pending debounced reload")
    assert.equal(w.closed, 1)
  } finally {
    mock.timers.reset()
  }
})

test("dispose cancels the pending reload of a burst (the second event's timer is the one tracked)", () => {
  const id = "zai-max-watch-burst-dispose"
  writeRaw(id, JSON.stringify({ accounts: [{ apiKey: "key-bd-0001" }] }))
  loadPool(id, { force: true })
  const { w, watchFn } = capturingWatch()
  watchPool(id, { watchFn })
  const file = basename(poolPath(id))
  const base = reloadCount(id)
  mock.timers.enable({ apis: ["setTimeout"] })
  try {
    w.cb("change", file)
    w.cb("change", file)
    disposeWatchers()
    mock.timers.tick(100)
    assert.equal(reloadCount(id), base, "no reload fires after dispose, however many events preceded it")
    assert.equal(w.closed, 1)
  } finally {
    mock.timers.reset()
  }
})

test("watchPool tolerates a watcher without unref(), and a late event after dispose neither throws nor drops its debounced reload", () => {
  const id = "zai-max-watch-nounref"
  let cb
  const closed = []
  const watcher = { close: () => closed.push(id) } // no unref(): the optional call must be skipped
  watchPool(id, { watchFn: (_dir, handler) => ((cb = handler), watcher) })
  assert.equal(watchFailures(id).length, 0, "a watcher without unref is not a setup failure")
  disposeWatchers()
  assert.deepEqual(closed, [id])
  mock.timers.enable({ apis: ["setTimeout"] })
  try {
    assert.doesNotThrow(() => cb("change", basename(poolPath(id))), "an event delivered after dispose must not throw")
    assert.equal(fileMissingLines(id).length, 0, "the reload is debounced, not immediate")
    mock.timers.tick(50)
    assert.equal(fileMissingLines(id).length, 1, "the late event's debounced forced reload still runs")
  } finally {
    mock.timers.reset()
  }
  disposeWatchers()
  assert.deepEqual(closed, [id, id], "the entry a late event re-registers still holds the watcher, so the next dispose closes it")
  assert.deepEqual(readLog().filter((l) => l.event === "pool_watcher_close_failed" && l.providerID === id), [])
})

test("watch debounce is trailing-edge: each event restarts the 50ms window and exactly one reload follows the last event", () => {
  const id = "zai-max-watch-trailing"
  writeRaw(id, JSON.stringify({ accounts: [{ apiKey: "key-tr-0001" }] }))
  loadPool(id, { force: true })
  const { w, watchFn } = capturingWatch()
  watchPool(id, { watchFn })
  const file = basename(poolPath(id))
  const base = reloadCount(id)
  mock.timers.enable({ apis: ["setTimeout"] })
  try {
    w.cb("change", file)
    mock.timers.tick(30)
    w.cb("change", file)
    mock.timers.tick(49)
    assert.equal(reloadCount(id), base, "49ms after the second event nothing has reloaded yet (the first timer was cancelled)")
    mock.timers.tick(1)
    assert.equal(reloadCount(id), base + 1, "exactly one reload at 50ms after the last event")
    mock.timers.tick(100)
    assert.equal(reloadCount(id), base + 1, "no further reload")
  } finally {
    mock.timers.reset()
    disposeWatchers()
  }
})

test("a watch-driven first read of a pool provisioned after startup is announced (plugin_loaded), not logged as a reload", () => {
  const id = "zai-max-watch-provisioned"
  const first = loadPool(id, { force: true }) // directory exists, file does not: the file-missing branch never announces
  assert.equal(first.announced, false)
  assert.deepEqual(eventsOf(id, "plugin_loaded"), [])
  const reloadsBefore = reloadCount(id) // the file-missing load logs its own pool_reloaded
  const { w, watchFn } = capturingWatch()
  watchPool(id, { watchFn })
  writeRaw(id, JSON.stringify({ accounts: [{ apiKey: "key-wp-0001" }, { apiKey: "key-wp-0002" }] }))
  mock.timers.enable({ apis: ["setTimeout"] })
  try {
    w.cb("change", basename(poolPath(id)))
    assert.deepEqual(eventsOf(id, "plugin_loaded"), [], "the reload is debounced")
    mock.timers.tick(50)
  } finally {
    mock.timers.reset()
    disposeWatchers()
  }
  assert.deepEqual(eventsOf(id, "plugin_loaded"), [{ event: "plugin_loaded", providerID: id, poolSize: 2, path: poolPath(id) }])
  assert.equal(reloadCount(id), reloadsBefore, "the first successful load is the announce, not a pool_reloaded")
  assert.equal(first.announced, true)
})

for (const code of ["ENOTDIR", "ENOSPC", "EPERM"]) {
  test(`watchPool: a ${code} watcher failure is logged loudly (only ENOENT is quiet)`, () => {
    const id = `zai-max-watch-${code.toLowerCase()}`
    watchPool(id, { watchFn: failingWatch(code, `${code} injected`) })
    const events = watchFailures(id)
    assert.equal(events.length, 1)
    assert.equal(events[0].code, code)
    assert.equal(events[0].error, `${code} injected`)
  })
}

test("watchPool: a thrown null (no code, no message) is logged as UNKNOWN, never re-thrown", () => {
  const id = "zai-max-watch-null"
  assert.doesNotThrow(() => watchPool(id, { watchFn: () => { throw null } }))
  const events = watchFailures(id)
  assert.equal(events.length, 1)
  assert.equal(events[0].code, "UNKNOWN")
  assert.equal(events[0].error, "null")
})

test("watchPool: an empty code is logged as-is and an empty message falls back to the error's string form", () => {
  const id = "zai-max-watch-empty"
  watchPool(id, { watchFn: () => { throw Object.assign(new Error(""), { code: "" }) } })
  const events = watchFailures(id)
  assert.equal(events.length, 1)
  assert.equal(events[0].code, "")
  assert.equal(events[0].error, "Error")
})

test("discoverPoolProviders: a thrown null is logged as UNKNOWN and returns []; only <prefix>*.json names count", () => {
  assert.deepEqual(discoverPoolProviders("zai-max-", { readdirFn: () => { throw null } }), [])
  const line = readLog().find((l) => l.event === "pool_discovery_failed" && l.code === "UNKNOWN" && l.error === "null")
  assert.ok(line, "a code-less, message-less failure is still logged")
  const names = [
    "zai-accounts-zai-max-x.json",
    "zai-accounts-zai-max-y.json.bak",
    "zai-accounts-zai-max-z",
    "zai-accounts-other-w.json",
    "old-zai-accounts-zai-max-q.json",
    "xzai-accounts-zai-max-q.json",
    "zai-accounts-zai-max-r.json~",
    "zai-accounts-zai-max-s.json.swp",
    "zai-max-t.json",
  ]
  assert.deepEqual(discoverPoolProviders("zai-max-", { readdirFn: () => names }), ["zai-max-x"])
})

// --- discovery failures ---

test("discoverPoolProviders: a non-ENOENT readdir failure is logged and returns [] (pools still load lazily)", () => {
  const blocker = join(work, "discovery-blocker")
  writeFileSync(blocker, "x")
  withAccountsDir(blocker, () => assert.deepEqual(discoverPoolProviders("zai-max-"), []))
  const line = readLog().find((l) => l.event === "pool_discovery_failed" && l.dir === blocker)
  assert.ok(line, `discovery failure must be logged, saw: ${JSON.stringify(readLog().map((l) => l.event))}`)
  assert.equal(line.code, "ENOTDIR")
  assert.match(line.error, /ENOTDIR/)
  assert.equal(line.note, "pools are not announced at startup; each pool still loads lazily on its first request")
})

test("discoverPoolProviders: an error without a code is logged with code UNKNOWN (injected readdir)", () => {
  const dir = join(work, "discovery-nocode")
  const readdirFn = () => {
    throw new Error("readdir boom")
  }
  withAccountsDir(dir, () => assert.deepEqual(discoverPoolProviders("zai-max-", { readdirFn }), []))
  const line = readLog().find((l) => l.event === "pool_discovery_failed" && l.dir === dir)
  assert.ok(line, "discovery failure must be logged")
  assert.equal(line.code, "UNKNOWN")
  assert.equal(line.error, "readdir boom")
})

// The quiet/loud table: only ENOENT (nothing provisioned yet) is quiet; every
// other readdir failure code is logged with its own code and message.
for (const [code, loud] of [["ENOENT", false], ["ENOTDIR", true], ["EACCES", true], ["EMFILE", true], ["EIO", true]]) {
  test(`discoverPoolProviders: a ${code} readdir failure is ${loud ? "logged loudly" : "quiet"} and returns []`, () => {
    const dir = join(work, `discovery-code-${code.toLowerCase()}`)
    const readdirFn = () => {
      throw Object.assign(new Error(`${code} injected`), { code })
    }
    withAccountsDir(dir, () => assert.deepEqual(discoverPoolProviders("zai-max-", { readdirFn }), []))
    const lines = readLog().filter((l) => l.event === "pool_discovery_failed" && l.dir === dir)
    if (!loud) return assert.deepEqual(lines, [], "ENOENT stays quiet")
    assert.equal(lines.length, 1)
    const { ts, ...whole } = lines[0]
    assert.ok(ts)
    assert.deepEqual(whole, {
      event: "pool_discovery_failed",
      dir,
      code,
      error: `${code} injected`,
      note: "pools are not announced at startup; each pool still loads lazily on its first request",
    })
  })
}


// --- apiKey shape validation (refuse the whole pool; never echo key text) ---



// Fabricated, non-secret-shaped fixture key: pieces joined at runtime.
function shapeKey(n, separator = "") {
  return [`shp${n}head`, `mid${n}segment`, `tail${n}zyxw`].join(separator)
}

const SHAPE_CASES = [
  { reason: "control-character", key: shapeKey(1, "\n"), name: "an interior newline" },
  { reason: "control-character", key: shapeKey(2, "\0"), name: "a NUL" },
  { reason: "control-character", key: shapeKey(3, "\r"), name: "a CR" },
  { reason: "control-character", key: shapeKey(4, "\t"), name: "a TAB" },
  { reason: "control-character", key: `${shapeKey(5)}\u007f`, name: "DEL (0x7f)" },
  { reason: "whitespace", key: shapeKey(6, " "), name: "an interior space" },
  { reason: "whitespace", key: ` ${shapeKey(7)}`, name: "a leading space" },
  { reason: "non-ascii", key: `${shapeKey(8)}\u00e9`, name: "a non-ASCII letter" },
  { reason: "non-ascii", key: `${shapeKey(9)}\u{1F511}`, name: "an emoji" },
  { reason: "too-long", key: shapeKey(10).padEnd(10000, "x"), name: "a 10k-character key" },
]

test("inspectPool classifies every malformed apiKey shape by reason class and refuses the whole pool", () => {
  for (const { reason, key, name } of SHAPE_CASES) {
    const inspected = inspectPool([{ label: "good", apiKey: shapeKey(11) }, { label: "bad", apiKey: key }])
    assert.equal(inspected.shapeValid, true, name)
    assert.deepEqual(inspected.invalidKeys, [{ index: 1, reason }], name)
    assert.deepEqual(inspected.accounts, [], `${name}: no partial pool - the good entry beside it is not served`)
    assert.equal(inspected.entryCount, 2, name)
  }
})

test("inspectPool precedence: too-long, then control-character, then whitespace, then non-ascii", () => {
  const max = apiKeyMaxChars()
  const long = "x".repeat(max + 1)
  assert.equal(inspectPool([{ apiKey: `${long}\n \u00e9` }]).invalidKeys[0].reason, "too-long")
  assert.equal(inspectPool([{ apiKey: "ab\n cd\u00e9" }]).invalidKeys[0].reason, "control-character")
  assert.equal(inspectPool([{ apiKey: "ab cd\u00e9" }]).invalidKeys[0].reason, "whitespace")
  assert.equal(inspectPool([{ apiKey: "abcd\u00e9" }]).invalidKeys[0].reason, "non-ascii")
})

test("inspectPool accepts every visible ASCII character (0x21-0x7E) and a key of exactly the maximum length", () => {
  let visible = ""
  for (let code = 0x21; code <= 0x7e; code += 1) visible += String.fromCharCode(code)
  const exact = "k".repeat(apiKeyMaxChars())
  const inspected = inspectPool([{ apiKey: visible }, { apiKey: exact }])
  assert.deepEqual(inspected.invalidKeys, [])
  assert.deepEqual(inspected.accounts.map((a) => a.apiKey), [visible, exact])
})

test("inspectPool: missing or empty apiKey keeps the drop behavior and is not an invalid key", () => {
  const inspected = inspectPool([{ label: "a" }, { apiKey: "" }, { apiKey: shapeKey(12) }])
  assert.deepEqual(inspected.invalidKeys, [])
  assert.deepEqual(inspected.droppedIndices, [0, 1])
  assert.equal(inspected.accounts.length, 1)
})

test("inspectPool lists every invalid entry with its index and reason", () => {
  const inspected = inspectPool([{ apiKey: shapeKey(13, "\n") }, { apiKey: shapeKey(14) }, { apiKey: shapeKey(15, " ") }, { apiKey: `${shapeKey(16)}\u00e9` }])
  assert.deepEqual(inspected.invalidKeys, [
    { index: 0, reason: "control-character" },
    { index: 2, reason: "whitespace" },
    { index: 3, reason: "non-ascii" },
  ])
  assert.deepEqual(inspected.accounts, [])
})

test("ZAI_API_KEY_MAX_CHARS moves the too-long boundary, read lazily at inspection time", async () => {
  const key = "m".repeat(20)
  await withEnv({ ZAI_API_KEY_MAX_CHARS: "19" }, () => assert.deepEqual(inspectPool([{ apiKey: key }]).invalidKeys, [{ index: 0, reason: "too-long" }]))
  await withEnv({ ZAI_API_KEY_MAX_CHARS: "20" }, () => assert.deepEqual(inspectPool([{ apiKey: key }]).invalidKeys, []))
  await withEnv({ ZAI_API_KEY_MAX_CHARS: null }, () => assert.equal(apiKeyMaxChars(), API_KEY_MAX_CHARS_DEFAULT))
})

test("loadPool refuses a pool with a malformed key: typed invalid-key failure naming only index and reason, never key text", () => {
  const id = "zai-max-pool-invalid-key"
  const bad = shapeKey(17, "\n")
  writeRaw(id, JSON.stringify({ accounts: [{ label: "good", apiKey: shapeKey(18) }, { label: "bad", apiKey: bad }, { label: "long", apiKey: shapeKey(19).padEnd(600, "y") }] }))
  const pool = loadPool(id, { force: true })
  assert.deepEqual(pool.accounts, [], "no partial pool")
  assert.deepEqual(pool.loadFailure, { kind: "invalid-key", detail: "entry 1 (control-character), entry 2 (too-long)" })
  assert.equal(
    poolUnusableDetail(pool),
    "has an invalid apiKey: entry 1 (control-character), entry 2 (too-long) (never echoed); fix or re-derive it",
  )
  const line = poolLoadFailureLog(id)
  assert.ok(line, "the refusal must be logged")
  assert.equal(line.cause, "invalid-key")
  assert.equal(line.path, poolPath(id))
  assert.equal(line.detail, "entry 1 (control-character), entry 2 (too-long)")
  const raw = readFileSync(LOG, "utf-8")
  for (const piece of [...bad.split("\n"), shapeKey(18), shapeKey(19)]) assert.ok(!raw.includes(piece), `the log must not contain ${piece}`)
})

test("invalid-key detail is bounded: at most MAX_INVALID_KEYS_LISTED entries are listed, then 'and N more'", () => {
  const id = "zai-max-pool-invalid-many"
  const extra = 3
  const accounts = Array.from({ length: MAX_INVALID_KEYS_LISTED + extra }, (_, i) => ({ apiKey: shapeKey(100 + i, " ") }))
  writeRaw(id, JSON.stringify({ accounts }))
  const pool = loadPool(id, { force: true })
  const expected = `${Array.from({ length: MAX_INVALID_KEYS_LISTED }, (_, i) => `entry ${i} (whitespace)`).join(", ")}, and ${extra} more`
  assert.equal(pool.loadFailure.detail, expected)
})

test("invalid-key stays cached until the pool file's mtime moves, then a fixed file loads", () => {
  const id = "zai-max-pool-invalid-cached"
  writeRaw(id, JSON.stringify({ accounts: [{ apiKey: shapeKey(20, "\n") }] }))
  const first = loadPool(id, { force: true })
  assert.equal(first.loadFailure.kind, "invalid-key")
  const logged = readLog().filter((l) => l.scope === "pool_load" && l.providerID === id).length
  loadPool(id)
  assert.equal(readLog().filter((l) => l.scope === "pool_load" && l.providerID === id).length, logged, "an unchanged mtime does not re-read")
  assert.equal(getPool(id).loadFailure.kind, "invalid-key")
  const path = poolPath(id)
  writeFileSync(path, JSON.stringify({ accounts: [{ apiKey: shapeKey(21) }] }))
  utimesSync(path, new Date(), new Date(Date.now() + 180000))
  const fixed = loadPool(id)
  assert.equal(fixed.loadFailure, null)
  assert.deepEqual(fixed.accounts.map((a) => a.apiKey), [shapeKey(21)])
})

// --- too-short, and the exact character-class boundaries ---

test("inspectPool: a key one character below MIN_SECRET_CHARS is refused as too-short, exactly MIN_SECRET_CHARS is accepted", () => {
  const below = "k".repeat(MIN_SECRET_CHARS - 1)
  const exact = "k".repeat(MIN_SECRET_CHARS)
  assert.deepEqual(inspectPool([{ apiKey: below }]).invalidKeys, [{ index: 0, reason: "too-short" }])
  assert.deepEqual(inspectPool([{ apiKey: exact }]).invalidKeys, [])
  assert.deepEqual(inspectPool([{ apiKey: exact }]).accounts.map((a) => a.apiKey), [exact])
  assert.deepEqual(inspectPool([{ apiKey: "k" }]).invalidKeys, [{ index: 0, reason: "too-short" }], "a one-character key is refused too")
})

test("inspectPool: a too-short key refuses the whole pool and the empty string stays a plain drop", () => {
  const inspected = inspectPool([{ apiKey: shapeKey(30) }, { apiKey: "k".repeat(MIN_SECRET_CHARS - 1) }, { apiKey: "" }])
  assert.deepEqual(inspected.accounts, [])
  assert.deepEqual(inspected.invalidKeys, [{ index: 1, reason: "too-short" }])
  assert.deepEqual(inspected.droppedIndices, [2])
})

test("inspectPool precedence keeps too-short last: a short key that is also a control character, space or non-ASCII reports that class", () => {
  assert.equal(inspectPool([{ apiKey: "a\nb" }]).invalidKeys[0].reason, "control-character")
  assert.equal(inspectPool([{ apiKey: "a b" }]).invalidKeys[0].reason, "whitespace")
  assert.equal(inspectPool([{ apiKey: "a\u00e9" }]).invalidKeys[0].reason, "non-ascii")
  assert.equal(inspectPool([{ apiKey: "abc" }]).invalidKeys[0].reason, "too-short")
})

test("inspectPool character-class boundaries: 0x1f is a control character, 0x20 whitespace, 0x21 and 0x7e are accepted, 0x7f is a control character, 0x80 is non-ascii", () => {
  const body = "k".repeat(MIN_SECRET_CHARS - 1)
  const reasonOf = (code) => inspectPool([{ apiKey: body + String.fromCharCode(code) }]).invalidKeys[0]?.reason ?? null
  assert.equal(reasonOf(0x1f), "control-character")
  assert.equal(reasonOf(0x20), "whitespace")
  assert.equal(reasonOf(0x21), null)
  assert.equal(reasonOf(0x7e), null)
  assert.equal(reasonOf(0x7f), "control-character")
  assert.equal(reasonOf(0x80), "non-ascii")
})

test("the invalid-key listing bound and the key-length default are single exported constants", () => {
  assert.ok(Number.isInteger(MAX_INVALID_KEYS_LISTED) && MAX_INVALID_KEYS_LISTED > 0)
  assert.ok(Number.isInteger(API_KEY_MAX_CHARS_DEFAULT) && API_KEY_MAX_CHARS_DEFAULT > MIN_SECRET_CHARS)
})

// --- a watch-triggered reload can never kill the host (round 1, item A) ---

test("a watch-triggered reload that throws (ZAI_API_KEY_MAX_CHARS retuned invalid) is logged as request_error scope pool_reload and never escapes the timer", async () => {
  const id = "zai-max-watch-reload-throws"
  writeRaw(id, JSON.stringify({ accounts: [{ apiKey: "key-wr-0001" }] }))
  loadPool(id, { force: true })
  const { w, watchFn } = capturingWatch()
  watchPool(id, { watchFn })
  const file = basename(poolPath(id))
  const uncaught = []
  const probe = (err) => uncaught.push(err)
  process.once("uncaughtException", probe)
  mock.timers.enable({ apis: ["setTimeout"] })
  try {
    await withEnv({ ZAI_API_KEY_MAX_CHARS: "not-a-number" }, () => {
      w.cb("change", file)
      assert.doesNotThrow(() => mock.timers.tick(50), "the debounce callback must not throw out of the timer")
    })
  } finally {
    mock.timers.reset()
    process.removeListener("uncaughtException", probe)
  }
  assert.deepEqual(uncaught, [], "nothing reached uncaughtException")
  const line = readLog().find((l) => l.event === "request_error" && l.scope === "pool_reload" && l.providerID === id)
  assert.ok(line, "the failed reload is logged loudly")
  assert.match(line.error, /^zai-multi-account: .*ZAI_API_KEY_MAX_CHARS/)
  // Nothing is swallowed: the next read of the (touched) pool file re-reads, throws the ConfigError, and the request path fails loudly.
  const path = poolPath(id)
  utimesSync(path, new Date(), new Date(Date.now() + 240000))
  await withEnv({ ZAI_API_KEY_MAX_CHARS: "not-a-number" }, () => {
    assert.throws(() => loadPool(id), (err) => err.name === "ConfigError" && /ZAI_API_KEY_MAX_CHARS/.test(err.message))
  })
})

test("the pool load path reads no numeric knob other than ZAI_API_KEY_MAX_CHARS (an invalid other knob cannot break a load or a watch reload)", async () => {
  const id = "zai-max-load-other-knobs"
  writeRaw(id, JSON.stringify({ accounts: [{ apiKey: "key-ok-0002" }] }))
  const others = ["ZAI_QUOTA_WAIT_MAX_MS", "ZAI_QUOTA_POLL_MS", "ZAI_MAX_RETRY_ATTEMPTS", "ZAI_ROTATE_COOLDOWN_MS"]
  const invalid = Object.fromEntries(others.map((variable) => [variable, "not-a-number"]))
  await withEnv(invalid, () => {
    assert.doesNotThrow(() => loadPool(id, { force: true }))
    assert.deepEqual(getPool(id).accounts.map((a) => a.apiKey), ["key-ok-0002"])
  })
})

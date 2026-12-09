// The secret registry is bounded (AzDO #3106 round 1): a hostile pool - a
// 20,000-entry file, or a multi-megabyte key made of 200k segments - must not
// grow the registry without bound or make every later scrub expensive.
//
// Assertions are on registry size and on operation counts (how many times the
// registry ordering is rebuilt), never on wall-clock time. This file runs in
// its own process: the registry is module-global and these tests deliberately
// fill it, so declaration order matters and nothing else shares it.
import { test } from "node:test"
import assert from "node:assert/strict"

const redact = () => import("../src/redact.js")
const { ConfigError } = await import("../src/config.js")

// A distinct fabricated key per n, made of non-secret-shaped parts.
const keyN = (n) => ["bnd", String(n).padStart(6, "0"), "fabricatedpart"].join("-")

test("the registry bounds are named, documented constants", async () => {
  const { MAX_SEGMENTS_PER_SECRET, MAX_REGISTRY_ENTRIES, MAX_REGISTRY_CHARS } = await redact()
  for (const [name, value] of Object.entries({ MAX_SEGMENTS_PER_SECRET, MAX_REGISTRY_ENTRIES, MAX_REGISTRY_CHARS })) {
    assert.ok(Number.isInteger(value) && value > 0, `${name} must be a positive integer, got ${value}`)
  }
  assert.ok(MAX_REGISTRY_ENTRIES > MAX_SEGMENTS_PER_SECRET * 2 + 2, "the registry holds more than one secret")
})

test("the registry ordering is lazy: registering many secrets never sorts, the first scrub sorts once", async () => {
  const { registerSecret, scrub, registeredSecretCount } = await redact()
  const originalSort = Array.prototype.sort
  let sorts = 0
  Array.prototype.sort = function countingSort(...args) {
    sorts += 1
    return originalSort.apply(this, args)
  }
  try {
    for (let n = 0; n < 500; n += 1) assert.equal(registerSecret(keyN(n)), true)
    assert.equal(sorts, 0, "registration must not re-sort the registry")
    scrub("first scrub")
    assert.equal(sorts, 1, "one sort rebuilds the order for the whole batch")
    scrub("second scrub")
    assert.equal(sorts, 1, "an unchanged registry is not re-sorted")
    registerSecret(keyN(10000))
    scrub("third scrub")
    assert.equal(sorts, 2, "growth marks the order dirty; the next scrub sorts once")
  } finally {
    Array.prototype.sort = originalSort
  }
  assert.ok(registeredSecretCount() >= 501)
})

test("a many-segment key is bounded per secret: at most MAX_SEGMENTS_PER_SECRET segments (each with its escaped form) plus the value", async () => {
  const { registerSecret, registeredSecretCount, MAX_SEGMENTS_PER_SECRET } = await redact()
  const before = registeredSecretCount()
  const segments = Array.from({ length: 200 }, (_, i) => `segment${String(i).padStart(4, "0")}`)
  assert.equal(registerSecret(segments.join(" ")), true)
  const grown = registeredSecretCount() - before
  assert.ok(grown <= 2 + 2 * MAX_SEGMENTS_PER_SECRET, `registered ${grown} entries for one 200-segment secret`)
  assert.ok(grown >= 1 + MAX_SEGMENTS_PER_SECRET, `the first ${MAX_SEGMENTS_PER_SECRET} segments are still registered (got ${grown} entries)`)
})

test("a key longer than the cap registers only itself (no segments), so a 600KB 60k-segment key adds at most two entries", async () => {
  const { registerSecret, registeredSecretCount, MAX_REGISTRY_CHARS } = await redact()
  const cap = 512
  const key = Array.from({ length: 60000 }, (_, i) => `seg${String(i).padStart(5, "0")}`).join(" ") // ~600KB, 60k segments
  assert.ok(key.length > cap && key.length < MAX_REGISTRY_CHARS, "fixture precondition")
  const before = registeredSecretCount()
  assert.equal(registerSecret(key, { maxSegmentedChars: cap }), true)
  assert.ok(registeredSecretCount() - before <= 2, `grew by ${registeredSecretCount() - before}`)
})

test("a 2MB 200k-segment key is refused outright (registry capacity), leaving the registry unchanged", async () => {
  const { registerSecret, registeredSecretCount, MAX_REGISTRY_CHARS } = await redact()
  const key = Array.from({ length: 200000 }, (_, i) => `s${String(i).padStart(6, "0")}`).join(" ") // ~1.6MB
  const big = key + " " + "x".repeat(MAX_REGISTRY_CHARS)
  const before = registeredSecretCount()
  assert.equal(registerSecret(big, { maxSegmentedChars: 512 }), false, "an over-budget secret reports that it was NOT registered")
  assert.equal(registeredSecretCount(), before, "a refused secret registers nothing at all (no partial registration)")
})

test("a 20,000-entry hostile pool is refused loudly with a typed error and the registry stays within its bound", async () => {
  const { registeredSecretCount, MAX_REGISTRY_ENTRIES } = await redact()
  const { inspectPool } = await import("../src/pool.js")
  const accounts = Array.from({ length: 20000 }, (_, i) => ({ label: `a${i}`, apiKey: keyN(100000 + i) }))
  let thrown
  try {
    inspectPool({ accounts })
  } catch (err) {
    thrown = err
  }
  assert.ok(thrown instanceof ConfigError, `expected a ConfigError, got ${thrown}`)
  assert.match(thrown.message, /secret registry/i)
  assert.match(thrown.message, new RegExp(String(MAX_REGISTRY_ENTRIES)))
  assert.ok(!thrown.message.includes("fabricatedpart"), "the refusal never echoes key text")
  assert.ok(registeredSecretCount() <= MAX_REGISTRY_ENTRIES, `registry grew to ${registeredSecretCount()}`)
})

test("with the registry full, scrub of a 1KB string still performs one pass per bounded entry and nothing registers more", async () => {
  const { registeredSecretCount, scrub, registerSecret, MAX_REGISTRY_ENTRIES } = await redact()
  const count = registeredSecretCount()
  assert.ok(count <= MAX_REGISTRY_ENTRIES)
  const text = `${"y".repeat(1000)} ${keyN(100003)}`
  const out = scrub(text)
  assert.ok(!out.includes(keyN(100003)), "a registered key is still scrubbed from the 1KB string")
  assert.equal(registerSecret(keyN(999999)), false, "a full registry refuses (never evicts) more secrets")
  assert.equal(registeredSecretCount(), count, "refusing registers nothing and evicts nothing")
})

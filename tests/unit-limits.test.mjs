// Unit tests: the zai-limits.json reader (src/limits.js) - the limitsPath
// knob, the estate grammar (closed top level {version, providers},
// zai-max-* ids, exactly one max_concurrent_requests knob per entry,
// integers 1..256), the loader states (missing / unreadable / corrupt /
// invalid grammar), the mtime re-read rule, and capFor lookups.
//
// Producer of record for the grammar: the estate repo's limits render
// (config/lib/settings/limits-render.mjs, AzDO #3061); this plugin side
// (AzDO #3062) consumes and enforces it. Refusals carry fixed text only:
// document content (keys, ids, values, parser output) is never echoed.
import { test, after } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync, chmodSync, utimesSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { withEnv } from "./helpers/env.mjs"

const work = mkdtempSync(join(tmpdir(), "zma-limits-test-"))
const LOG = join(work, "limits.log")

process.env.ZAI_ACCOUNTS_DIR = work
process.env.ZAI_MULTI_ACCOUNT_LOG = LOG

const { limitsPath, accountsDir, ConfigError } = await import("../src/config.js")
const { quotaWaitMaxMs } = await import("../src/config.js")
const { loadLimits, capFor, ProviderLimiter } = await import("../src/limits.js")
const { rejectionOf } = await import("./helpers/rejection.mjs")
const { assertAttributedOnce } = await import("./helpers/attribution.mjs")

after(() => rmSync(work, { recursive: true, force: true }))

function readLog() {
  try {
    return readFileSync(LOG, "utf-8").trim().split("\n").filter((l) => l.length > 0).map((l) => JSON.parse(l))
  } catch {
    return []
  }
}

// Writes a limits document and pins an explicit mtime so same-pinned
// writes are stat-identical (the Same-Date pattern from unit-pool: an
// identical Date input stores identical nanoseconds on every platform).
function writeLimits(path, text, mtimeMs = Date.now() + 60000) {
  writeFileSync(path, text)
  utimesSync(path, new Date(mtimeMs), new Date(mtimeMs))
  return mtimeMs
}

// The error a refusing load throws, failing the test when it resolves.
function refusalOf(fn) {
  try {
    fn()
  } catch (err) {
    return err
  }
  throw new Error("precondition: the load was expected to refuse this document")
}

const REMEDIATION = "restore the document rendered by the estate's limits render"

// --- limitsPath knob ---

test("limitsPath defaults to zai-limits.json in the accounts dir, tracking ZAI_ACCOUNTS_DIR", async () => {
  const overrideDir = join(work, "accounts-override")
  await withEnv({ ZAI_ACCOUNTS_DIR: overrideDir, ZAI_LIMITS_FILE: null }, () => {
    assert.equal(limitsPath(), join(overrideDir, "zai-limits.json"))
    assert.equal(accountsDir(), overrideDir)
  })
  await withEnv({ ZAI_LIMITS_FILE: null }, () => {
    assert.equal(limitsPath(), join(work, "zai-limits.json"))
  })
})

test("ZAI_LIMITS_FILE overrides the path; an empty value falls back to the default", async () => {
  const override = join(work, "custom-limits.json")
  await withEnv({ ZAI_LIMITS_FILE: override }, () => {
    assert.equal(limitsPath(), override)
  })
  await withEnv({ ZAI_LIMITS_FILE: "" }, () => {
    assert.equal(limitsPath(), join(work, "zai-limits.json"))
  })
})

// --- grammar refusals (fixed texts, the path, the remediation) ---

const GRAMMAR_REFUSALS = [
  { name: "not valid JSON", text: '{"version":1,', fixed: "the zai limits document is not valid JSON" },
  { name: "a JSON array", text: "[]", fixed: "the zai limits document is not a JSON object" },
  { name: "a JSON string", text: '"limits"', fixed: "the zai limits document is not a JSON object" },
  { name: "a JSON number", text: "3", fixed: "the zai limits document is not a JSON object" },
  { name: "JSON null", text: "null", fixed: "the zai limits document is not a JSON object" },
  { name: "a missing version", text: '{"providers":{}}', fixed: "the zai limits document must carry version 1" },
  { name: "version 2", text: '{"version":2,"providers":{}}', fixed: "the zai limits document must carry version 1" },
  { name: "a string version", text: '{"version":"1","providers":{}}', fixed: "the zai limits document must carry version 1" },
  { name: "an unknown top-level key", text: '{"version":1,"providers":{},"extra":true}', fixed: "unknown top-level key (the document carries exactly version and providers)" },
  { name: "missing providers", text: '{"version":1}', fixed: "providers is missing or is not a JSON object of provider entries" },
  { name: "a providers array", text: '{"version":1,"providers":[]}', fixed: "providers is missing or is not a JSON object of provider entries" },
  { name: "a providers string", text: '{"version":1,"providers":"nope"}', fixed: "providers is missing or is not a JSON object of provider entries" },
  { name: "an id without the zai-max- prefix", text: '{"version":1,"providers":{"other-provider":{"max_concurrent_requests":4}}}', fixed: "a provider id must start with zai-max- and match ^[a-z0-9][a-z0-9_-]*$ (providers entry 0)" },
  { name: "an id outside the charset", text: '{"version":1,"providers":{"zai-max-UPPER":{"max_concurrent_requests":4}}}', fixed: "a provider id must start with zai-max- and match ^[a-z0-9][a-z0-9_-]*$ (providers entry 0)" },
  { name: "an id that only looks like the prefix", text: '{"version":1,"providers":{"zai-maxlookalike":{"max_concurrent_requests":4}}}', fixed: "a provider id must start with zai-max- and match ^[a-z0-9][a-z0-9_-]*$ (providers entry 0)" },
  { name: "a number entry", text: '{"version":1,"providers":{"zai-max-a":5}}', fixed: "the entry of the provider at position 0 is not a JSON object" },
  { name: "a null entry", text: '{"version":1,"providers":{"zai-max-a":null}}', fixed: "the entry of the provider at position 0 is not a JSON object" },
  { name: "an array entry", text: '{"version":1,"providers":{"zai-max-a":[4]}}', fixed: "the entry of the provider at position 0 is not a JSON object" },
  { name: "an unknown entry key", text: '{"version":1,"providers":{"zai-max-a":{"max_concurrent_requests":4,"bonus":1}}}', fixed: "unknown key in the entry of the provider at position 0 (the entry carries exactly max_concurrent_requests)" },
  { name: "an empty entry", text: '{"version":1,"providers":{"zai-max-a":{}}}', fixed: "unknown key in the entry of the provider at position 0 (the entry carries exactly max_concurrent_requests)" },
  { name: "a wrong single entry key", text: '{"version":1,"providers":{"zai-max-a":{"concurrency":4}}}', fixed: "unknown key in the entry of the provider at position 0 (the entry carries exactly max_concurrent_requests)" },
  { name: "a zero cap", text: '{"version":1,"providers":{"zai-max-a":{"max_concurrent_requests":0}}}', fixed: "the max_concurrent_requests cap of the provider at position 0 must be an integer from 1 to 256" },
  { name: "a negative cap", text: '{"version":1,"providers":{"zai-max-a":{"max_concurrent_requests":-1}}}', fixed: "the max_concurrent_requests cap of the provider at position 0 must be an integer from 1 to 256" },
  { name: "a cap above 256", text: '{"version":1,"providers":{"zai-max-a":{"max_concurrent_requests":257}}}', fixed: "the max_concurrent_requests cap of the provider at position 0 must be an integer from 1 to 256" },
  { name: "a fractional cap", text: '{"version":1,"providers":{"zai-max-a":{"max_concurrent_requests":1.5}}}', fixed: "the max_concurrent_requests cap of the provider at position 0 must be an integer from 1 to 256" },
  { name: "a string cap", text: '{"version":1,"providers":{"zai-max-a":{"max_concurrent_requests":"16"}}}', fixed: "the max_concurrent_requests cap of the provider at position 0 must be an integer from 1 to 256" },
  { name: "a null cap", text: '{"version":1,"providers":{"zai-max-a":{"max_concurrent_requests":null}}}', fixed: "the max_concurrent_requests cap of the provider at position 0 must be an integer from 1 to 256" },
  { name: "a boolean cap", text: '{"version":1,"providers":{"zai-max-a":{"max_concurrent_requests":true}}}', fixed: "the max_concurrent_requests cap of the provider at position 0 must be an integer from 1 to 256" },
]

test("every grammar rule refuses with its fixed text, the path, and the remediation", async () => {
  for (const [i, { name, text, fixed }] of GRAMMAR_REFUSALS.entries()) {
    const path = join(work, `limits-refusal-${i}.json`)
    writeLimits(path, text)
    await withEnv({ ZAI_LIMITS_FILE: path }, () => {
      const err = refusalOf(() => loadLimits({ force: true }))
      assert.ok(err instanceof ConfigError, `${name}: must be a ConfigError, got: ${err?.constructor?.name}`)
      assert.ok(err.message.includes(fixed), `${name}: fixed text missing, got: ${err.message}`)
      assert.ok(err.message.includes(path), `${name}: must name the path, got: ${err.message}`)
      assert.ok(err.message.includes(REMEDIATION), `${name}: must carry the remediation, got: ${err.message}`)
      assert.doesNotMatch(err.message, /missing or empty/, `${name}: must never say 'missing or empty'`)
    })
  }
})

test("offending providers are named by 0-based position in Object.keys order, never by id or content", async () => {
  const idPath = join(work, "limits-position-id.json")
  writeLimits(idPath, JSON.stringify({ version: 1, providers: { "zai-max-ok": { max_concurrent_requests: 4 }, "zai-max-UPPER": { max_concurrent_requests: 4 } } }))
  await withEnv({ ZAI_LIMITS_FILE: idPath }, () => {
    const err = refusalOf(() => loadLimits({ force: true }))
    assert.ok(err.message.includes("(providers entry 1)"), err.message)
    assert.ok(!err.message.includes("zai-max-UPPER"), "the offending id must not be echoed")
  })

  const capPath = join(work, "limits-position-cap.json")
  writeLimits(capPath, JSON.stringify({
    version: 1,
    providers: {
      "zai-max-first": { max_concurrent_requests: 4 },
      "zai-max-second": { max_concurrent_requests: 5 },
      "zai-max-third": { max_concurrent_requests: 0 },
    },
  }))
  await withEnv({ ZAI_LIMITS_FILE: capPath }, () => {
    const err = refusalOf(() => loadLimits({ force: true }))
    assert.ok(err.message.includes("the max_concurrent_requests cap of the provider at position 2 must be an integer from 1 to 256"), err.message)
    assert.ok(!err.message.includes("zai-max-third"), "the offending id must not be echoed")
  })
})

test("refusals never echo document content: marker strings in keys, ids, and values never surface", async () => {
  const marker = (suffix) => `secret-marker-${suffix}`
  const cases = [
    // Unknown top-level key carrying a marker.
    { doc: { version: 1, providers: {}, [marker("key")]: true } },
    // Bad provider id carrying a marker (position 1, after a valid entry).
    { doc: { version: 1, providers: { "zai-max-ok": { max_concurrent_requests: 4 }, [marker("id")]: { max_concurrent_requests: 4 } } } },
    // Hostile cap value carrying a marker.
    { doc: { version: 1, providers: { "zai-max-ok": { max_concurrent_requests: marker("value") } } } },
  ]
  for (const [i, { doc }] of cases.entries()) {
    const path = join(work, `limits-marker-${i}.json`)
    writeLimits(path, JSON.stringify(doc))
    await withEnv({ ZAI_LIMITS_FILE: path }, () => {
      const err = refusalOf(() => loadLimits({ force: true }))
      assert.ok(err instanceof ConfigError)
      const serialized = JSON.stringify({ event: "request_error", scope: "limits", error: err.message })
      for (const m of ["secret-marker-key", "secret-marker-id", "secret-marker-value"]) {
        assert.ok(!err.message.includes(m), `${i}: the error message must not carry the marker ${m}: ${err.message}`)
        assert.ok(!serialized.includes(m), `${i}: the serialized log line must not carry the marker ${m}`)
      }
    })
  }
})

// --- valid documents ---

test("the estate's example document loads: the cap lands exactly and unlisted providers are uncapped", async () => {
  const path = join(work, "limits-example.json")
  // Byte-exact the estate's committed example document.
  writeLimits(path, '{ "version": 1, "providers": { "zai-max-1": { "max_concurrent_requests": 16 } } }')
  await withEnv({ ZAI_LIMITS_FILE: path }, () => {
    loadLimits({ force: true, announce: true })
    assert.equal(capFor("zai-max-1"), 16)
    assert.equal(capFor("zai-max-2"), undefined, "a zai-max-* provider with no entry is uncapped")
  })
})

test("a multi-entry document maps every cap exactly, boundary values and the full charset included", async () => {
  const path = join(work, "limits-multi.json")
  writeLimits(path, JSON.stringify({
    version: 1,
    providers: {
      "zai-max-a": { max_concurrent_requests: 1 },
      "zai-max-b": { max_concurrent_requests: 256 },
      "zai-max-c-d_e": { max_concurrent_requests: 7 },
    },
  }))
  await withEnv({ ZAI_LIMITS_FILE: path }, () => {
    loadLimits({ force: true })
    assert.equal(capFor("zai-max-a"), 1)
    assert.equal(capFor("zai-max-b"), 256)
    assert.equal(capFor("zai-max-c-d_e"), 7)
    assert.equal(capFor("zai-max-unknown"), undefined)
    const line = readLog().filter((l) => l.event === "limits_loaded" && l.path === path).pop()
    assert.ok(line, "a valid load must log limits_loaded")
    assert.equal(line.providers, 3)
  })
})

// --- loader states: missing ---

test("a missing file leaves the limiter inactive: capFor is undefined and limits_missing is loud exactly once", async () => {
  const path = join(work, "limits-gone.json")
  await withEnv({ ZAI_LIMITS_FILE: path }, () => {
    const missingCount = () => readLog().filter((l) => l.event === "limits_missing" && l.path === path).length
    assert.equal(capFor("zai-max-anything"), undefined, "missing: the limiter is inactive")
    assert.equal(missingCount(), 1, "loud on the transition into missing")
    assert.equal(capFor("zai-max-anything"), undefined)
    loadLimits({ force: true })
    assert.equal(missingCount(), 1, "silent while it stays missing")
  })
})

test("a valid document that goes missing logs limits_missing per transition and recaps when restored", async () => {
  const path = join(work, "limits-vanish.json")
  const T = Date.now() + 180000
  const doc = JSON.stringify({ version: 1, providers: { "zai-max-vanish": { max_concurrent_requests: 9 } } })
  writeLimits(path, doc, T)
  await withEnv({ ZAI_LIMITS_FILE: path }, () => {
    const missingCount = () => readLog().filter((l) => l.event === "limits_missing" && l.path === path).length
    assert.equal(capFor("zai-max-vanish"), 9)
    assert.equal(missingCount(), 0, "no missing log while the document is present")
    rmSync(path)
    assert.equal(capFor("zai-max-vanish"), undefined)
    assert.equal(missingCount(), 1, "loud on the transition into missing")
    assert.equal(capFor("zai-max-vanish"), undefined)
    assert.equal(missingCount(), 1, "silent while it stays missing")
    writeLimits(path, doc, T + 1000)
    assert.equal(capFor("zai-max-vanish"), 9, "restored: caps apply again without a restart")
    rmSync(path)
    assert.equal(capFor("zai-max-vanish"), undefined)
    assert.equal(missingCount(), 2, "each transition into missing is loud")
  })
})

// --- loader states: unreadable (present but not readable) ---

test("a present-but-unreadable document (path is a directory) fails fast naming the path and the errno code", async () => {
  const path = join(work, "limits-isdir.json")
  mkdirSync(path)
  try {
    await withEnv({ ZAI_LIMITS_FILE: path }, () => {
      const err = refusalOf(() => loadLimits({ force: true }))
      assert.ok(err instanceof ConfigError)
      assert.ok(err.message.includes(path), err.message)
      assert.match(err.message, /EISDIR/)
      assert.ok(err.message.includes(REMEDIATION), err.message)
      assert.doesNotMatch(err.message, /missing or empty/)
    })
  } finally {
    rmSync(path, { recursive: true, force: true })
  }
})

test("a stat failure other than ENOENT (EACCES parent) fails fast naming path and code, never 'missing or empty'", async () => {
  assert.notEqual(process.getuid(), 0, "precondition: root ignores directory permissions, so this test cannot prove anything as root")
  const dir = join(work, "eacces-limits-dir")
  const path = join(dir, "zai-limits.json")
  mkdirSync(dir)
  writeLimits(path, JSON.stringify({ version: 1, providers: {} }))
  chmodSync(dir, 0o000)
  try {
    await withEnv({ ZAI_LIMITS_FILE: path }, () => {
      const err = refusalOf(() => loadLimits({ force: true }))
      assert.ok(err instanceof ConfigError)
      assert.ok(err.message.includes(path), err.message)
      assert.match(err.message, /EACCES/)
      assert.ok(err.message.includes(REMEDIATION), err.message)
      assert.doesNotMatch(err.message, /missing or empty/)
    })
  } finally {
    chmodSync(dir, 0o700)
    rmSync(dir, { recursive: true, force: true })
  }
})

// --- failed reads are re-attempted: the failed parse is never cached ---

test("a corrupt document is re-attempted on the next load: fixing it applies with the SAME mtime, no force", async () => {
  const path = join(work, "limits-corrupt-fixable.json")
  const T = Date.now() + 240000
  writeLimits(path, "{nope", T)
  await withEnv({ ZAI_LIMITS_FILE: path }, () => {
    const err = refusalOf(() => loadLimits({ force: true }))
    assert.ok(err instanceof ConfigError)
    assert.ok(err.message.includes("the zai limits document is not valid JSON"), err.message)
    // Fix the document while keeping the exact same mtime: the failed parse
    // must not have been cached against it.
    writeLimits(path, JSON.stringify({ version: 1, providers: { "zai-max-fixed": { max_concurrent_requests: 3 } } }), T)
    assert.equal(capFor("zai-max-fixed"), 3, "the fix applies on the next non-forced read")
  })
})

test("a grammar-invalid document is re-attempted on the next load: the correction applies with the SAME mtime", async () => {
  const path = join(work, "limits-version-fixable.json")
  const T = Date.now() + 300000
  writeLimits(path, JSON.stringify({ version: 2, providers: {} }), T)
  await withEnv({ ZAI_LIMITS_FILE: path }, () => {
    refusalOf(() => loadLimits({ force: true }))
    writeLimits(path, JSON.stringify({ version: 1, providers: { "zai-max-vfixed": { max_concurrent_requests: 12 } } }), T)
    assert.equal(capFor("zai-max-vfixed"), 12, "the correction applies on the next non-forced read")
  })
})

// --- mtime re-read rule ---

test("loadLimits short-circuits on unchanged mtime and re-reads when mtime moves", async () => {
  const path = join(work, "limits-mtime.json")
  const T = Date.now() + 360000
  writeLimits(path, JSON.stringify({ version: 1, providers: { "zai-max-a": { max_concurrent_requests: 16 } } }), T)
  await withEnv({ ZAI_LIMITS_FILE: path }, () => {
    loadLimits({ force: true })
    assert.equal(capFor("zai-max-a"), 16)
    const loadedCount = () => readLog().filter((l) => l.event === "limits_loaded" && l.path === path).length
    const afterFirst = loadedCount()

    // Swap the content while restoring the exact same mtime: the read path
    // must NOT re-parse (the cache still holds the old cap).
    writeLimits(path, JSON.stringify({ version: 1, providers: { "zai-max-a": { max_concurrent_requests: 5 } } }), T)
    assert.equal(capFor("zai-max-a"), 16, "unchanged mtime must short-circuit the re-read")
    assert.equal(loadedCount(), afterFirst, "no limits_loaded on the short-circuit")

    // Move the mtime: the read path re-parses and the new cap applies.
    writeLimits(path, JSON.stringify({ version: 1, providers: { "zai-max-a": { max_concurrent_requests: 5 } } }), T + 5000)
    assert.equal(capFor("zai-max-a"), 5, "moved mtime must trigger the re-read")
    assert.equal(loadedCount(), afterFirst + 1, "a re-parse announces limits_loaded")
  })
})

test("retuning ZAI_LIMITS_FILE to another document applies on the next read (a path change re-reads)", async () => {
  const p1 = join(work, "limits-retune-a.json")
  const p2 = join(work, "limits-retune-b.json")
  const T = Date.now() + 420000
  writeLimits(p1, JSON.stringify({ version: 1, providers: { "zai-max-retune": { max_concurrent_requests: 16 } } }), T)
  writeLimits(p2, JSON.stringify({ version: 1, providers: { "zai-max-retune": { max_concurrent_requests: 8 } } }), T)
  await withEnv({ ZAI_LIMITS_FILE: p1 }, () => {
    assert.equal(capFor("zai-max-retune"), 16)
  })
  await withEnv({ ZAI_LIMITS_FILE: p2 }, () => {
    assert.equal(capFor("zai-max-retune"), 8, "the path change must force the re-read")
  })
})

// --- ProviderLimiter: per-provider in-flight concurrency enforcement ---

// Lets pending acquire promises reach their wait point without sleeping:
// bounded setImmediate turns only, no timers.
async function settleTurns(turns = 5) {
  for (let i = 0; i < turns; i++) await new Promise((r) => setImmediate(r))
}

test("ProviderLimiter: an uncapped provider acquires instantly (no document, or no entry)", async () => {
  const path = join(work, "limits-lim-uncapped.json")
  writeLimits(path, JSON.stringify({ version: 1, providers: { "zai-max-limother": { max_concurrent_requests: 2 } } }))
  const limiter = new ProviderLimiter()
  await withEnv({ ZAI_LIMITS_FILE: path }, async () => {
    await limiter.acquire("zai-max-limnone")
    await limiter.acquire("zai-max-limnone")
    limiter.release("zai-max-limnone")
    limiter.release("zai-max-limnone")
  })
  const limiter2 = new ProviderLimiter()
  await withEnv({ ZAI_LIMITS_FILE: join(work, "limits-lim-absent.json") }, async () => {
    await limiter2.acquire("zai-max-lim-absent")
    await limiter2.acquire("zai-max-lim-absent")
    limiter2.release("zai-max-lim-absent")
    limiter2.release("zai-max-lim-absent")
  })
})

test("ProviderLimiter: at the cap, waiters queue FIFO, release hands over directly, and inFlight is unchanged by a handover", async () => {
  const path = join(work, "limits-lim-fifo.json")
  writeLimits(path, JSON.stringify({ version: 1, providers: { "zai-max-limfifo": { max_concurrent_requests: 1 } } }))
  await withEnv({ ZAI_LIMITS_FILE: path }, async () => {
    const limiter = new ProviderLimiter()
    await limiter.acquire("zai-max-limfifo") // the only slot
    const order = []
    const b = limiter.acquire("zai-max-limfifo").then(() => order.push("b"), () => order.push("b"))
    const c = limiter.acquire("zai-max-limfifo").then(() => order.push("c"), () => order.push("c"))
    await settleTurns()
    assert.deepEqual(order, [], "both waiters must be held at the cap")
    const holds = readLog().filter((l) => l.event === "limiter_hold" && l.providerID === "zai-max-limfifo")
    assert.equal(holds.length, 2, "each hold must be logged")
    assert.deepEqual(holds.map((l) => l.queueLength), [1, 2], "the queue length is pinned per waiter")
    assert.equal(holds[0].cap, 1)
    assert.equal(holds[0].inFlight, 1)
    assert.equal(holds[0].budgetMs, quotaWaitMaxMs(), "the hold budget is ZAI_QUOTA_WAIT_MAX_MS")

    limiter.release("zai-max-limfifo") // direct handover to b
    await b
    await settleTurns()
    assert.deepEqual(order, ["b"], "FIFO: the first waiter resumes first")
    const resumes = readLog().filter((l) => l.event === "limiter_resume" && l.providerID === "zai-max-limfifo")
    assert.equal(resumes.length, 1)
    assert.ok(resumes[0].waited >= 0)

    // A handover keeps inFlight unchanged: a NEW acquire must queue, not
    // slip into a freed slot.
    let dSettled = false
    const d = limiter.acquire("zai-max-limfifo").then(() => { dSettled = true }, () => { dSettled = true })
    await settleTurns()
    assert.equal(dSettled, false, "handover must not have freed a slot")

    limiter.release("zai-max-limfifo") // handover to c
    await c
    assert.deepEqual(order, ["b", "c"])
    limiter.release("zai-max-limfifo") // handover to d
    await d
    assert.equal(dSettled, true)
    limiter.release("zai-max-limfifo") // drain: inFlight 0
  })
})

test("ProviderLimiter: a waiter past its budget is exhausted - rejected with the attributed error and removed from the queue", async (t) => {
  const path = join(work, "limits-lim-budget.json")
  writeLimits(path, JSON.stringify({ version: 1, providers: { "zai-max-limbudget": { max_concurrent_requests: 1 } } }))
  await withEnv({ ZAI_LIMITS_FILE: path, ZAI_QUOTA_WAIT_MAX_MS: "500" }, async () => {
    const limiter = new ProviderLimiter()
    // The mocked clock starts at a fixed epoch; the wait budget is read
    // lazily inside acquire, so everything below runs on the mock.
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000000 })
    await limiter.acquire("zai-max-limbudget") // the slot
    const waiter = limiter.acquire("zai-max-limbudget") // queues with a 500ms deadline
    await settleTurns()
    t.mock.timers.tick(500) // the deadline fires: the waiter is exhausted, never bypassed
    const thrown = await waiter.then(() => Promise.reject(new Error("the waiter must have been exhausted")), (err) => err)
    assert.ok(thrown instanceof Error)
    assertAttributedOnce(thrown.message, "thrown limiter-exhausted error")
    assert.match(thrown.message, /is at its concurrency cap/)
    assert.match(thrown.message, /waited 500ms/)
    assert.match(thrown.message, /500ms budget/)
    assert.match(thrown.message, /refusing to bypass the provider cap/)
    const exhausted = readLog().filter((l) => l.event === "limiter_exhausted" && l.providerID === "zai-max-limbudget").pop()
    assert.ok(exhausted, "limiter_exhausted must be logged")
    assert.equal(exhausted.cap, 1)
    assert.equal(exhausted.waited, 500)
    assert.equal(exhausted.budgetMs, 500)

    // The exhausted waiter is REMOVED from the queue: releasing the slot
    // must not hand over to it (no limiter_resume), and a fresh acquire
    // takes the freed slot immediately.
    const resumesBefore = readLog().filter((l) => l.event === "limiter_resume" && l.providerID === "zai-max-limbudget").length
    limiter.release("zai-max-limbudget")
    const resumesAfter = readLog().filter((l) => l.event === "limiter_resume" && l.providerID === "zai-max-limbudget").length
    assert.equal(resumesAfter, resumesBefore, "an exhausted waiter is not handed over")
    let nextSettled = false
    const next = limiter.acquire("zai-max-limbudget").then(() => { nextSettled = true }, () => { nextSettled = true })
    await settleTurns()
    assert.equal(nextSettled, true, "a fresh acquire takes the freed slot immediately")
    limiter.release("zai-max-limbudget")
  })
})

test("ProviderLimiter: release for a provider with no slot is a no-op that never corrupts the counts", async () => {
  const path = join(work, "limits-lim-ghost.json")
  writeLimits(path, JSON.stringify({ version: 1, providers: { "zai-max-limghost": { max_concurrent_requests: 1 } } }))
  await withEnv({ ZAI_LIMITS_FILE: path }, async () => {
    const limiter = new ProviderLimiter()
    assert.doesNotThrow(() => limiter.release("zai-max-limghost"))
    assert.doesNotThrow(() => limiter.release("zai-max-limghost"))
    limiter.release("zai-max-never-seen")
    await limiter.acquire("zai-max-limghost") // the counts still work
    let second = false
    const p = limiter.acquire("zai-max-limghost").then(() => { second = true }, () => { second = true })
    await settleTurns()
    assert.equal(second, false, "the cap still binds after ghost releases")
    limiter.release("zai-max-limghost")
    await p
    limiter.release("zai-max-limghost")
  })
})

test("ProviderLimiter: the cap is re-read on every acquire - a raised cap admits, a lowered cap never cancels in-flight", async () => {
  const path = join(work, "limits-lim-reread.json")
  const id = "zai-max-limre"
  const T = Date.now() + 480000
  writeLimits(path, JSON.stringify({ version: 1, providers: { [id]: { max_concurrent_requests: 1 } } }), T)
  await withEnv({ ZAI_LIMITS_FILE: path }, async () => {
    const limiter = new ProviderLimiter()
    await limiter.acquire(id)
    let queued = false
    const second = limiter.acquire(id).then(() => { queued = true }, () => { queued = true })
    await settleTurns()
    assert.equal(queued, false, "cap 1: the second acquire queues")

    // Raise the cap to 3 by editing the document (mtime moves): NEW acquires
    // compare against the raised cap and are admitted - behind the queued
    // waiter, which the raised cap releases first (FIFO, never barged).
    writeLimits(path, JSON.stringify({ version: 1, providers: { [id]: { max_concurrent_requests: 3 } } }), T + 1000)
    await limiter.acquire(id)
    // Drain: the queued waiter is already admitted by the raised cap; every
    // release frees one of the three slots.
    limiter.release(id)
    await second
    assert.equal(queued, true)
    limiter.release(id)
    limiter.release(id)

    // Lower the cap back to 1 while two are in flight: neither is cancelled;
    // they drain naturally and a third acquire queues. Releases converge:
    // the first release drains (2 > 1), the second hands the slot to the
    // queued waiter (1 <= 1).
    writeLimits(path, JSON.stringify({ version: 1, providers: { [id]: { max_concurrent_requests: 2 } } }), T + 2000)
    const limiter2 = new ProviderLimiter()
    await limiter2.acquire(id)
    await limiter2.acquire(id)
    writeLimits(path, JSON.stringify({ version: 1, providers: { [id]: { max_concurrent_requests: 1 } } }), T + 3000)
    let third = false
    const p3 = limiter2.acquire(id).then(() => { third = true }, () => { third = true })
    await settleTurns()
    assert.equal(third, false, "cap lowered to 1: the third acquire queues")
    limiter2.release(id) // 2 in flight > cap 1: drain, no admission
    await settleTurns()
    assert.equal(third, false, "a release over the lowered cap drains instead of admitting")
    limiter2.release(id) // 1 in flight <= cap 1: handover to the queue head
    await p3
    assert.equal(third, true, "the in-flight requests were never cancelled; the queue resumes within the cap")
    limiter2.release(id)
  })
})

test("ProviderLimiter: a lowered cap converges - releases drain before any queued waiter is admitted", async () => {
  const path = join(work, "limits-lim-converge.json")
  const id = "zai-max-limconv"
  const T = Date.now() + 540000
  writeLimits(path, JSON.stringify({ version: 1, providers: { [id]: { max_concurrent_requests: 2 } } }), T)
  await withEnv({ ZAI_LIMITS_FILE: path }, async () => {
    const limiter = new ProviderLimiter()
    await limiter.acquire(id)
    await limiter.acquire(id) // inFlight 2 == cap 2
    let firstSettled = false
    let secondSettled = false
    const w1 = limiter.acquire(id).then(() => { firstSettled = true }, () => { firstSettled = true })
    const w2 = limiter.acquire(id).then(() => { secondSettled = true }, () => { secondSettled = true })
    await settleTurns()
    assert.equal(firstSettled, false, "precondition: the first waiter is queued")
    assert.equal(secondSettled, false, "precondition: the second waiter is queued")
    const holds = readLog().filter((l) => l.event === "limiter_hold" && l.providerID === id)
    assert.equal(holds.length, 2, "both waiters must be logged as held")

    // Lower the cap to 1 while two are in flight and two waiters queued.
    writeLimits(path, JSON.stringify({ version: 1, providers: { [id]: { max_concurrent_requests: 1 } } }), T + 1000)

    // Release 1: 2 in flight > lowered cap 1 -> a pure decrement, NO admission
    // (count-preserving handover would never drain to the lowered cap).
    limiter.release(id)
    await settleTurns()
    assert.equal(firstSettled, false, "a release over the lowered cap must drain, not admit")
    // Release 2: 1 in flight <= cap 1 -> the slot goes to the FIFO head.
    limiter.release(id)
    await w1
    assert.equal(firstSettled, true, "the FIFO head is admitted once inFlight is within the lowered cap")
    assert.equal(secondSettled, false, "exactly one waiter is admitted: no handover past the lowered cap")
    const resumes = readLog().filter((l) => l.event === "limiter_resume" && l.providerID === id)
    assert.equal(resumes.length, 1, "exactly one limiter_resume under the lowered cap")

    // A NEW acquire still holds: inFlight 1 == lowered cap 1.
    let thirdSettled = false
    const w3 = limiter.acquire(id).then(() => { thirdSettled = true }, () => { thirdSettled = true })
    await settleTurns()
    assert.equal(thirdSettled, false, "a new acquire queues at the lowered cap")

    // Cleanup: hand the queued waiters in, then drain, so later tests start clean.
    limiter.release(id)
    await w2
    assert.equal(secondSettled, true)
    limiter.release(id)
    await w3
    assert.equal(thirdSettled, true)
    limiter.release(id)
  })
})

// --- acquire reports whether it took a slot; FIFO and raised-cap drain; release with an unreadable cap ---

function limitsDoc(id, cap) {
  return JSON.stringify({ version: 1, providers: { [id]: { max_concurrent_requests: cap } } })
}

// Tracks when a limiter acquire settles and what it resolved to, so a test
// asserts order and result without timers.
function track(promise, order, label) {
  const entry = { settled: false, value: undefined, label }
  const done = promise.then(
    (value) => { entry.settled = true; entry.value = value; order.push(label) },
    (err) => { entry.settled = true; entry.value = err; order.push(label) },
  )
  return { entry, done }
}

test("ProviderLimiter: acquire resolves true when it took a slot (counted admission and handover) and false when uncapped", async () => {
  const path = join(work, "limits-lim-took.json")
  const id = "zai-max-limtook"
  writeLimits(path, limitsDoc(id, 1), Date.now() + 600000)
  await withEnv({ ZAI_LIMITS_FILE: path }, async () => {
    const limiter = new ProviderLimiter()
    assert.equal(await limiter.acquire(id), true, "a counted admission took a slot")
    const order = []
    const waiter = track(limiter.acquire(id), order, "w")
    await settleTurns()
    assert.equal(waiter.entry.settled, false, "precondition: the waiter is queued")
    limiter.release(id) // handover to the waiter
    await waiter.done
    assert.equal(waiter.entry.value, true, "a handover to a waiter took a slot")
    limiter.release(id)
    assert.equal(limiter.inFlight.get(id), 0)
    // An unlisted provider is uncapped: no slot is taken, and nothing is counted.
    assert.equal(await limiter.acquire("zai-max-limtook-unlisted"), false, "an unlisted provider is uncapped: no slot")
  })
  const limiter2 = new ProviderLimiter()
  await withEnv({ ZAI_LIMITS_FILE: join(work, "limits-lim-took-absent.json") }, async () => {
    assert.equal(await limiter2.acquire(id), false, "a missing document is uncapped: no slot")
  })
})

test("ProviderLimiter: a raised cap releases every queued waiter in FIFO order on the next release", async () => {
  const path = join(work, "limits-lim-raise-release.json")
  const id = "zai-max-limraiserel"
  const T = Date.now() + 660000
  writeLimits(path, limitsDoc(id, 1), T)
  await withEnv({ ZAI_LIMITS_FILE: path }, async () => {
    const limiter = new ProviderLimiter()
    await limiter.acquire(id)
    const order = []
    const w1 = track(limiter.acquire(id), order, "w1")
    const w2 = track(limiter.acquire(id), order, "w2")
    await settleTurns()
    assert.deepEqual(order, [], "precondition: both waiters are queued at cap 1")

    writeLimits(path, limitsDoc(id, 5), T + 1000) // raise the cap while two wait
    limiter.release(id)
    await settleTurns()
    assert.deepEqual(order, ["w1", "w2"], "FIFO: both waiters are admitted, in order, by one release under the raised cap")
    assert.equal(w1.entry.value, true)
    assert.equal(w2.entry.value, true)
    assert.equal(limiter.inFlight.get(id), 2, "the handed-over slot plus the drained admission: two in flight")
    const resumes = readLog().filter((l) => l.event === "limiter_resume" && l.providerID === id)
    assert.equal(resumes.length, 2, "one limiter_resume per admitted waiter")
    limiter.release(id)
    limiter.release(id)
    assert.equal(limiter.inFlight.get(id), 0)
  })
})

test("ProviderLimiter: a raised cap releases queued waiters on the next acquire, which then queues behind none", async () => {
  const path = join(work, "limits-lim-raise-acquire.json")
  const id = "zai-max-limraiseacq"
  const T = Date.now() + 720000
  writeLimits(path, limitsDoc(id, 1), T)
  await withEnv({ ZAI_LIMITS_FILE: path }, async () => {
    const limiter = new ProviderLimiter()
    await limiter.acquire(id)
    const order = []
    const w1 = track(limiter.acquire(id), order, "w1")
    const w2 = track(limiter.acquire(id), order, "w2")
    await settleTurns()
    assert.deepEqual(order, [], "precondition: both waiters are queued at cap 1")

    writeLimits(path, limitsDoc(id, 4), T + 1000)
    const fresh = track(limiter.acquire(id), order, "fresh")
    await settleTurns()
    // A fast-path acquire resolves through fewer promise hops than a queued
    // waiter's gate, so the settle ORDER across the two paths is not the
    // admission order; the waiters' relative order and the counts are.
    assert.deepEqual(order.filter((label) => label !== "fresh"), ["w1", "w2"], "the queued waiters are admitted in FIFO order")
    assert.equal(w1.entry.value, true)
    assert.equal(w2.entry.value, true)
    assert.equal(fresh.entry.settled, true, "the new acquire is admitted under the raised cap")
    assert.equal(fresh.entry.value, true)
    const resumes = readLog().filter((l) => l.event === "limiter_resume" && l.providerID === id)
    assert.equal(resumes.length, 2, "one limiter_resume per drained waiter")
    assert.equal(limiter.inFlight.get(id), 4, "initial holder, two drained waiters, and the new acquire")
    for (let i = 0; i < 4; i++) limiter.release(id)
    assert.equal(limiter.inFlight.get(id), 0)
  })
})

test("ProviderLimiter: a new acquire never barges ahead of a queued waiter after a conservative drain", async () => {
  const path = join(work, "limits-lim-nobarge.json")
  const id = "zai-max-limnobarge"
  const T = Date.now() + 780000
  writeLimits(path, limitsDoc(id, 1), T)
  await withEnv({ ZAI_LIMITS_FILE: path }, async () => {
    const limiter = new ProviderLimiter()
    await limiter.acquire(id)
    const order = []
    const waiter = track(limiter.acquire(id), order, "waiter")
    await settleTurns()
    assert.deepEqual(order, [], "precondition: the waiter is queued")

    // An invalid document: the release drains conservatively (inFlight 0, queue non-empty).
    writeLimits(path, JSON.stringify({ version: 2, providers: {} }), T + 1000)
    limiter.release(id)
    writeLimits(path, limitsDoc(id, 1), T + 2000) // restored: a free slot, a waiting waiter

    const fresh = track(limiter.acquire(id), order, "fresh")
    await settleTurns()
    assert.deepEqual(order, ["waiter"], "the queued waiter takes the free slot; the new acquire queues behind it")
    assert.equal(fresh.entry.settled, false, "the new acquire must not barge ahead")
    assert.equal(limiter.inFlight.get(id), 1)
    limiter.release(id) // handover to the fresh acquire
    await fresh.done
    assert.deepEqual(order, ["waiter", "fresh"])
    limiter.release(id)
    assert.equal(limiter.inFlight.get(id), 0)
  })
})

test("ProviderLimiter: release under an unreadable cap never throws, logs limiter_release_cap_unreadable, and drains without admitting", async () => {
  const path = join(work, "limits-lim-relinvalid.json")
  const id = "zai-max-limrelinv"
  const T = Date.now() + 840000
  writeLimits(path, limitsDoc(id, 1), T)
  await withEnv({ ZAI_LIMITS_FILE: path }, async () => {
    const limiter = new ProviderLimiter()
    await limiter.acquire(id)
    const order = []
    const waiter = track(limiter.acquire(id), order, "waiter")
    await settleTurns()
    assert.deepEqual(order, [], "precondition: the waiter is queued")

    writeLimits(path, JSON.stringify({ version: 2, providers: {} }), T + 1000)
    const before = readLog().filter((l) => l.event === "limiter_release_cap_unreadable" && l.providerID === id).length
    assert.doesNotThrow(() => limiter.release(id))
    await settleTurns()
    assert.equal(waiter.entry.settled, false, "no admission on an unknown cap")
    const events = readLog().filter((l) => l.event === "limiter_release_cap_unreadable" && l.providerID === id)
    assert.equal(events.length - before, 1, "the unreadable cap is logged exactly once per release")
    const { ts, event, providerID, ...rest } = events[events.length - 1]
    assert.deepEqual(rest, { cause: "config_error" }, "the event carries only fixed fields: no path, no document content")
    assert.ok(typeof ts === "string" && event === "limiter_release_cap_unreadable" && providerID === id)

    // The decrement happened: once the document is valid again the next
    // acquire admits the queued waiter into the freed slot (it stays queued
    // forever if the slot was never freed), and the new acquire queues behind it.
    writeLimits(path, limitsDoc(id, 1), T + 2000)
    const fresh = track(limiter.acquire(id), order, "fresh")
    await settleTurns()
    assert.deepEqual(order, ["waiter"], "the freed slot admitted the queued waiter")
    assert.equal(fresh.entry.settled, false)
    limiter.release(id) // hygiene: handover to fresh, then drain
    await fresh.done
    limiter.release(id)
    assert.equal(limiter.inFlight.get(id), 0)
  })
})

test("ProviderLimiter: a release with no counted slot never hands over uncounted - the drain admits and counts the waiter", async () => {
  const path = join(work, "limits-lim-zeroslot.json")
  const id = "zai-max-limzeroslot"
  const T = Date.now() + 1020000
  writeLimits(path, limitsDoc(id, 1), T)
  await withEnv({ ZAI_LIMITS_FILE: path }, async () => {
    const limiter = new ProviderLimiter()
    await limiter.acquire(id)
    const order = []
    const waiter = track(limiter.acquire(id), order, "waiter")
    await settleTurns()
    writeLimits(path, JSON.stringify({ version: 2, providers: {} }), T + 1000)
    limiter.release(id) // conservative drain: inFlight 0, the waiter still queued
    writeLimits(path, limitsDoc(id, 1), T + 2000)
    limiter.release(id) // no slot to give: must not hand over without counting
    await settleTurns()
    assert.equal(waiter.entry.settled, true, "the readable cap admits the waiter")
    assert.equal(limiter.inFlight.get(id), 1, "the admitted waiter is counted: an uncounted handover would leave 0 in flight")
    limiter.release(id)
    assert.equal(limiter.inFlight.get(id), 0)
  })
})

// --- the cap becomes undefined while waiters are queued ---

// The two ways a provider's cap turns undefined under a live queue: the
// document is deleted (missing = uncapped), or it still exists but no
// longer lists the provider. Each is exercised through both drain triggers.
const UNDEFINED_CAP_CASES = [
  {
    name: "the limits document is deleted",
    slug: "deleted",
    uncap: (path) => rmSync(path, { force: true }),
  },
  {
    name: "the document no longer lists the provider",
    slug: "unlisted",
    uncap: (path, T, otherID) => writeLimits(path, limitsDoc(otherID, 1), T + 1000),
  },
]

const UNDEFINED_CAP_TRIGGERS = [
  {
    name: "the next acquire",
    slug: "acquire",
    // acquire drains the whole queue (the holder keeps its slot), and the new
    // acquire is uncapped: false, no slot.
    fire: async (limiter, id) => {
      assert.equal(await limiter.acquire(id), false, "the new acquire is uncapped: it takes no slot")
      return 4 // the original holder plus the three drained waiters
    },
  },
  {
    name: "the next release",
    slug: "release",
    // release hands its slot to the FIFO head, then drains the rest.
    fire: async (limiter, id) => {
      limiter.release(id)
      return 3 // the handed-over slot plus two drained waiters
    },
  },
]

for (const capCase of UNDEFINED_CAP_CASES) {
  for (const trigger of UNDEFINED_CAP_TRIGGERS) {
    test(`ProviderLimiter: when ${capCase.name} with waiters queued, ${trigger.name} admits every waiter in FIFO order and counts each slot`, async () => {
      const path = join(work, `limits-lim-undef-${capCase.slug}-${trigger.slug}.json`)
      const id = `zai-max-limundef-${capCase.slug}-${trigger.slug}`
      const T = Date.now() + 1080000
      writeLimits(path, limitsDoc(id, 1), T)
      await withEnv({ ZAI_LIMITS_FILE: path }, async () => {
        const limiter = new ProviderLimiter()
        assert.equal(await limiter.acquire(id), true, "the holder takes the only slot")
        const order = []
        const waiters = ["w1", "w2", "w3"].map((label) => track(limiter.acquire(id), order, label))
        await settleTurns()
        assert.deepEqual(order, [], "precondition: all three waiters are queued at cap 1")
        assert.equal(limiter.queues.get(id).length, 3)

        capCase.uncap(path, T, `${id}-other`)
        assert.equal(capFor(id), undefined, "precondition: the cap is now undefined")
        const holders = await trigger.fire(limiter, id)
        await settleTurns()

        assert.deepEqual(order, ["w1", "w2", "w3"], "FIFO: every queued waiter is admitted, in order, under the undefined cap")
        for (const waiter of waiters) assert.equal(waiter.entry.value, true, `${waiter.entry.label} took a slot`)
        assert.equal(limiter.inFlight.get(id), holders, "each admitted waiter took a counted slot")
        assert.equal(limiter.queues.get(id).length, 0, "no waiter is left queued")
        const resumes = readLog().filter((l) => l.event === "limiter_resume" && l.providerID === id)
        assert.equal(resumes.length, 3, "one limiter_resume per admitted waiter")

        for (let i = 0; i < holders; i++) limiter.release(id)
        assert.equal(limiter.inFlight.get(id), 0, "releasing every holder returns the counter to zero")
        assert.equal(limiter.queues.get(id).length, 0)
      })
    })
  }
}

// --- AzDO #2984 phase 2: the estate chain verification (the ratified #224
// surface through the plugin limiter) ---

// The ratified estate surface (AzDO #224, estate repo at 9e4de955): the
// per-model defaults (glm-5.3: 40, glm-5.3-flash: 50, glm-5.4: 30) resolve at
// provider_model scope in the generator's fan-out render, while the limits
// document the estate render DELIVERS to this plugin carries the
// PROVIDER-scope caps - for the two estate zai providers, exactly this
// document (config/lib/settings/limits-render.mjs over defaults.json's
// provider entries; the estate pins the same bytes in
// tests/settings-limits-render.test.mjs). The chain test: the rendered bytes
// load; the caps arrive intact; a provider the estate does not render stays
// uncapped.
test("the estate-rendered document for the ratified #224 defaults loads: both estate providers arrive intact, an unlisted provider is uncapped", async () => {
  const path = join(work, "limits-chain-ratified.json")
  writeLimits(path, `${JSON.stringify({
    version: 1,
    providers: {
      "zai-max-brim_1": { max_concurrent_requests: 40 },
      "zai-max-brim_2": { max_concurrent_requests: 40 },
    },
  }, null, 2)}\n`)
  await withEnv({ ZAI_LIMITS_FILE: path }, async () => {
    assert.equal(capFor("zai-max-brim_1"), 40, "the ratified brim_1 provider cap arrives intact")
    assert.equal(capFor("zai-max-brim_2"), 40, "the ratified brim_2 provider cap arrives intact")
    assert.equal(capFor("zai-max-unlisted"), undefined, "a provider the estate does not render is uncapped")
  })
})

test("ProviderLimiter: a parallel acquire storm never exceeds the cap - exactly the cap admitted, the overflow queues, releases hand over FIFO (deterministic clock, no sleeps)", async (t) => {
  const path = join(work, "limits-lim-storm.json")
  writeLimits(path, JSON.stringify({ version: 1, providers: { "zai-max-storm": { max_concurrent_requests: 3 } } }))
  await withEnv({ ZAI_LIMITS_FILE: path, ZAI_QUOTA_WAIT_MAX_MS: "5000" }, async () => {
    const limiter = new ProviderLimiter()
    // The mocked clock starts at a fixed epoch: the waiters' deadline timers
    // fire only when the test ticks past the budget, so the storm below is
    // fully deterministic (no sleeps, no wall clock). The acquire promises
    // are captured, never awaited en masse: a queued acquire's promise stays
    // pending until a handover or the deadline, so awaiting it here would
    // deadlock the test against the mocked clock. Settlement is observed
    // through side-effect markers instead - index i resolves to i when
    // admitted/resumed, to -(i+1) when exhausted.
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 2000000 })
    const acquires = Array.from({ length: 10 }, () => limiter.acquire("zai-max-storm"))
    const settledOrder = []
    acquires.forEach((p, i) => p.then(() => settledOrder.push(i), () => settledOrder.push(-(i + 1))))
    await settleTurns()

    // Phase 1: exactly the cap is admitted; the overflow queues and nothing
    // rejects before the budget expires.
    assert.deepEqual(settledOrder, [0, 1, 2], "exactly the cap (the first three acquires) admitted under the parallel storm")
    assert.equal(limiter.inFlight.get("zai-max-storm"), 3, "inFlight never exceeds the cap under parallel load")
    assert.equal(limiter.queues.get("zai-max-storm")?.length, 7, "the storm overflow queues in submission order")
    const holds = readLog().filter((l) => l.event === "limiter_hold" && l.providerID === "zai-max-storm")
    assert.equal(holds.length, 7, "every queued acquire logs exactly one hold")
    assert.ok(holds.every((l) => l.cap === 3 && l.inFlight <= 3), "every hold observes the cap and inFlight within it")

    // Phase 2: three releases hand over to the FIFO head - the resumed
    // waiters are exactly acquires 3, 4, 5 in submission order, and
    // inFlight stays at the cap through each handover.
    for (let i = 0; i < 3; i++) {
      limiter.release("zai-max-storm")
      await settleTurns()
      assert.equal(limiter.inFlight.get("zai-max-storm"), 3, "a handover keeps inFlight at the cap")
    }
    assert.deepEqual(settledOrder, [0, 1, 2, 3, 4, 5], "handovers resume the queued waiters strictly FIFO")

    // Phase 3: the clock ticks past the budget - the four still-queued
    // waiters exhaust: rejected with the attributed error, never bypassing
    // the cap, and the exhaustion never frees a counted slot.
    t.mock.timers.tick(5000)
    await settleTurns()
    assert.deepEqual(settledOrder, [0, 1, 2, 3, 4, 5, -7, -8, -9, -10], "the remaining queued waiters exhaust at the deadline")
    assert.equal(limiter.inFlight.get("zai-max-storm"), 3, "the exhaustion never frees a counted slot")
    const exhausted = readLog().filter((l) => l.event === "limiter_exhausted" && l.providerID === "zai-max-storm")
    assert.equal(exhausted.length, 4, "every exhausted waiter logs its exhaustion")
    assert.ok(exhausted.every((l) => l.cap === 3 && l.waited === 5000), "exhaustion names the cap and the full budget")
    const resumed = readLog().filter((l) => l.event === "limiter_resume" && l.providerID === "zai-max-storm")
    assert.equal(resumed.length, 3, "exactly three waiters resumed by handover")
  })
})

test("ProviderLimiter: the ratified #224 caps hold under a two-provider parallel storm - each provider admits exactly its own cap, independently", async (t) => {
  const path = join(work, "limits-chain-storm.json")
  writeLimits(path, `${JSON.stringify({
    version: 1,
    providers: {
      "zai-max-brim_1": { max_concurrent_requests: 40 },
      "zai-max-brim_2": { max_concurrent_requests: 40 },
    },
  }, null, 2)}\n`)
  await withEnv({ ZAI_LIMITS_FILE: path, ZAI_QUOTA_WAIT_MAX_MS: "5000" }, async () => {
    const limiter = new ProviderLimiter()
    // The estate-rendered document for the ratified #224 defaults (both
    // estate providers at their provider-scope cap of 40) under an
    // interleaved parallel storm: 45 acquires per provider, submitted in
    // alternation. Same capture-not-await pattern as the single-provider
    // storm - a queued gate awaited here would deadlock against the mocked
    // clock.
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 3000000 })
    const storm1 = []
    const storm2 = []
    for (let i = 0; i < 45; i++) {
      storm1.push(limiter.acquire("zai-max-brim_1"))
      storm2.push(limiter.acquire("zai-max-brim_2"))
    }
    let admitted1 = 0
    let admitted2 = 0
    let exhausted1 = 0
    let exhausted2 = 0
    storm1.forEach((p) => p.then(() => { admitted1 += 1 }, () => { exhausted1 += 1 }))
    storm2.forEach((p) => p.then(() => { admitted2 += 1 }, () => { exhausted2 += 1 }))
    await settleTurns()

    // Phase 1: each provider admits exactly its own ratified cap; both
    // overflows queue; nothing rejects before the budget expires.
    assert.equal(admitted1, 40, "brim_1 admits exactly its ratified cap under the storm")
    assert.equal(admitted2, 40, "brim_2 admits exactly its ratified cap under the storm, independently")
    assert.equal(exhausted1 + exhausted2, 0, "nothing rejects before the budget expires")
    assert.equal(limiter.inFlight.get("zai-max-brim_1"), 40, "brim_1 inFlight at the cap")
    assert.equal(limiter.inFlight.get("zai-max-brim_2"), 40, "brim_2 inFlight at the cap")
    const holds1 = readLog().filter((l) => l.event === "limiter_hold" && l.providerID === "zai-max-brim_1")
    const holds2 = readLog().filter((l) => l.event === "limiter_hold" && l.providerID === "zai-max-brim_2")
    assert.equal(holds1.length, 5, "brim_1 queues its overflow")
    assert.equal(holds2.length, 5, "brim_2 queues its overflow")
    assert.ok(holds1.every((l) => l.cap === 40 && l.inFlight <= 40), "brim_1 holds observe the cap")
    assert.ok(holds2.every((l) => l.cap === 40 && l.inFlight <= 40), "brim_2 holds observe the cap")

    // Phase 2: releasing brim_1's slots admits brim_1's waiters and touches
    // brim_2 not at all (provider independence under load).
    for (let i = 0; i < 5; i++) {
      limiter.release("zai-max-brim_1")
      await settleTurns()
    }
    assert.equal(admitted1, 45, "brim_1's five releases resume all five of its queued waiters")
    assert.equal(admitted2, 40, "brim_1's releases never move brim_2's admissions")
    assert.equal(exhausted1 + exhausted2, 0, "no waiter exhausts while releases keep arriving")
    assert.equal(limiter.inFlight.get("zai-max-brim_1"), 40, "brim_1 handovers keep inFlight at the cap")
    assert.equal(limiter.inFlight.get("zai-max-brim_2"), 40, "brim_2 inFlight untouched")

    // Phase 3: the clock ticks past the budget - brim_2's five still-queued
    // waiters exhaust (never bypassing their provider's cap); brim_1 has
    // nobody left in queue.
    t.mock.timers.tick(5000)
    await settleTurns()
    assert.equal(exhausted2, 5, "brim_2's queued overflow exhausts at the deadline")
    assert.equal(exhausted1, 0, "brim_1 has no waiter left to exhaust")
    assert.equal(limiter.inFlight.get("zai-max-brim_1"), 40, "the exhaustion never frees a counted slot (brim_1)")
    assert.equal(limiter.inFlight.get("zai-max-brim_2"), 40, "the exhaustion never frees a counted slot (brim_2)")
  })
})

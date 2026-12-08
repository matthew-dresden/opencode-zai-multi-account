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
const { loadLimits, capFor } = await import("../src/limits.js")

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

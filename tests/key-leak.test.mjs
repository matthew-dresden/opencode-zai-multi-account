// End-to-end key-material hygiene (AzDO #3106). A pool key must never reach a
// thrown error, a log line, or the process output streams - not whole, not as
// a segment, and not as a leading fragment (the only key-derived text allowed
// anywhere is the masked tail in the keyPrefix field of a key that is at
// least MASK_MIN_LENGTH characters long).
//
// Sections:
//   1. pool-load refusal: a malformed key refuses the whole pool, typed.
//   2. request-time auth catch: headers.set throws (independent of the shape
//      check) with the key embedded in the error, in a cause chain, or in a
//      thrown string.
//   3. positive control: a well-formed key works and is masked.
//   4. the choke points (pluginError, errText, ConfigError).
//   5. property tests derived from the SHIPPED SOURCES: every logLine event
//      name, every field slot; and structural scans proving the single sink
//      and the single error-construction points.
//
// All fixture keys are FABRICATED at runtime from non-secret-shaped parts.
import { test, after } from "node:test"
import assert from "node:assert/strict"
import { inspect } from "node:util"
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, rmSync, utimesSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { withEnv } from "./helpers/env.mjs"
import { assertAttributedOnce } from "./helpers/attribution.mjs"
import { rejectionOf } from "./helpers/rejection.mjs"

const work = mkdtempSync(join(tmpdir(), "zma-key-leak-test-"))
const LOG = join(work, "plugin.log")
const REPO = new URL("..", import.meta.url).pathname
const CODING_URL = "https://api.z.ai/api/coding/paas/v4/chat/completions"

process.env.ZAI_ACCOUNTS_DIR = work
process.env.ZAI_MULTI_ACCOUNT_LOG = LOG
process.env.ZAI_QUOTA_POLL_MS = "10"
process.env.ZAI_ROTATE_COOLDOWN_MS = "40"
delete process.env.ZAI_API_KEY_MAX_CHARS

const { pathOf, getPool } = await import("../src/pool.js")
const mod = await import("../index.js")
const config = await import("../src/config.js")
const { logLine, pluginError, errText } = await import("../src/log.js")
const { MASK_MIN_LENGTH, MASK_VISIBLE_CHARS } = config

const hooks = new Map()
const cleanup = await mod.default.setup({
  session: {
    hook: async (name, cb) => {
      hooks.set(name, cb)
      return { dispose: async () => hooks.delete(name) }
    },
  },
})
after(() => {
  cleanup()
  rmSync(work, { recursive: true, force: true })
})

// ---------------------------------------------------------------- fixtures

// A fabricated key: three segments (each >= 8 chars) joined by `separator`.
// n makes the leading and trailing characters unique per key, so a
// leaked fragment is attributable and never collides with another key.
function makeKey(n, separator = "") {
  const id = String(n).padStart(3, "0")
  return [`_${id}alphaseg`, `m${id}betasegment`, `gammaseg${id}_`].join(separator)
}

// A 10k-character key with a unique head and tail and a varied body.
function makeLongKey(n) {
  const id = String(n).padStart(3, "0")
  const body = Array.from({ length: 1250 }, (_, i) => `s${i}`.padEnd(8, "q")).join("")
  return `_${id}${body}${id}_`
}

const chars = (key) => Array.from(key)
const leading4 = (key) => chars(key).slice(0, 4).join("")
const tail4 = (key) => chars(key).slice(-4).join("")

// Everything that must never appear in any output: the key, its JSON-escaped
// form, every whitespace/control-separated segment >= 8 chars, and the leading
// four characters. (The trailing four are policed separately: the masked tail
// is the one allowed key-derived text.)
function forbiddenFragments(key) {
  const out = new Set([key, JSON.stringify(key).slice(1, -1), leading4(key)])
  for (const segment of key.split(/[\s\u0000-\u001f\u007f]+/)) {
    if (segment.length >= 8) {
      out.add(segment)
      out.add(JSON.stringify(segment).slice(1, -1))
    }
  }
  return [...out].filter((fragment) => fragment.length > 0)
}

function assertNoKeyIn(label, key, text, { allowTail = false } = {}) {
  const fragments = forbiddenFragments(key)
  if (!allowTail) fragments.push(tail4(key))
  for (const fragment of fragments) {
    assert.ok(!text.includes(fragment), `${label}: leaked ${JSON.stringify(fragment.length > 40 ? `${fragment.slice(0, 40)}...(${fragment.length} chars)` : fragment)}`)
  }
}

// A thrown value rendered every way an operator, a log, or a host might.
function errorArtifacts(thrown) {
  const artifacts = []
  if (!(thrown instanceof Error)) return [["thrown value", String(thrown)]]
  artifacts.push(["inspect", inspect(thrown, { depth: null })])
  artifacts.push(["json", JSON.stringify(thrown, Object.getOwnPropertyNames(thrown))])
  const seen = new Set()
  for (let link = thrown, depth = 0; link instanceof Error && !seen.has(link); link = link.cause, depth += 1) {
    seen.add(link)
    artifacts.push([`message[${depth}]`, link.message], [`stack[${depth}]`, String(link.stack)])
    artifacts.push([`json[${depth}]`, JSON.stringify(link, Object.getOwnPropertyNames(link))])
  }
  return artifacts
}

function readLogText() {
  try {
    return readFileSync(LOG, "utf-8")
  } catch {
    return ""
  }
}

function readLog() {
  return readLogText().trim().split("\n").filter((l) => l.length > 0).map((l) => JSON.parse(l))
}

// Runs fn while recording everything written to stdout/stderr (still passed
// through, so the test runner's own reporting is untouched).
async function captured(fn) {
  const chunks = []
  const originals = { err: process.stderr.write, out: process.stdout.write }
  process.stderr.write = function (chunk, ...rest) {
    chunks.push(String(chunk))
    return originals.err.call(this, chunk, ...rest)
  }
  process.stdout.write = function (chunk, ...rest) {
    chunks.push(String(chunk))
    return originals.out.call(this, chunk, ...rest)
  }
  try {
    const result = await fn()
    return { result, output: chunks.join("") }
  } finally {
    process.stderr.write = originals.err
    process.stdout.write = originals.out
  }
}

function writePool(providerID, accounts) {
  const path = pathOf(providerID)
  writeFileSync(path, JSON.stringify({ accounts }))
  utimesSync(path, new Date(), new Date(Date.now() + 60000))
}

function reqEvent(providerID, body = { model: "glm-5.3-flash", messages: [] }) {
  return {
    sessionID: "s1",
    agent: "build",
    model: { providerID, id: "glm-5.3-flash", variant: "default" },
    kind: "primary",
    request: new Request(CODING_URL, { method: "POST", body: JSON.stringify(body) }),
  }
}

// A request whose headers.set throws what makeError builds - the real Node
// failure mode for a malformed Authorization value, injected for a key that
// is perfectly valid in the pool so the shape check is out of the picture.
function reqEventWithThrowingHeaders(providerID, makeError) {
  const event = reqEvent(providerID)
  Object.defineProperty(event.request, "headers", {
    value: {
      set() {
        throw makeError()
      },
      get() {
        return null
      },
    },
  })
  return event
}

function resEvent(event, status) {
  return { sessionID: event.sessionID, agent: "build", model: event.model, kind: event.kind, request: event.request, response: new Response("{}", { status }) }
}

// The log text with the keyPrefix field removed: the masked tail is allowed
// there and nowhere else.
function logTextWithoutKeyPrefix() {
  return readLog().map((l) => JSON.stringify({ ...l, keyPrefix: undefined })).join("\n")
}

function assertNoLeakAnywhere(label, key, thrown, output, { logMayCarryMaskedTail = false } = {}) {
  for (const [name, text] of errorArtifacts(thrown)) assertNoKeyIn(`${label} ${name}`, key, text)
  assertNoKeyIn(`${label} log file`, key, logMayCarryMaskedTail ? logTextWithoutKeyPrefix() : readLogText())
  assertNoKeyIn(`${label} stdout/stderr`, key, output)
}

// -------------------------------------------- 1. pool-load refusal (whole)

const MALFORMED = [
  { name: "an interior newline", reason: "control-character", key: (n) => makeKey(n, "\n") },
  { name: "a NUL", reason: "control-character", key: (n) => makeKey(n, "\0") },
  { name: "a CR", reason: "control-character", key: (n) => makeKey(n, "\r") },
  { name: "a TAB", reason: "control-character", key: (n) => makeKey(n, "\t") },
  { name: "an interior space", reason: "whitespace", key: (n) => makeKey(n, " ") },
  { name: "a non-ASCII character", reason: "non-ascii", key: (n) => `${makeKey(n)}\u00e9` },
  { name: "a 10k-character key", reason: "too-long", key: (n) => makeLongKey(n) },
  { name: "a key shorter than the scrubbing floor (7 characters)", reason: "too-short", key: (n) => `sh${String(n).padStart(3, "0")}xy` },
]

MALFORMED.forEach(({ name, reason, key }, i) => {
  test(`a pool with ${name} is refused whole: typed invalid-key, no partial pool, no key text anywhere`, async () => {
    const providerID = `zai-max-leak-refuse-${i}`
    const bad = key(10 + i)
    const good = makeKey(40 + i)
    writePool(providerID, [{ label: "good-first", apiKey: good }, { label: "bad-second", apiKey: bad }])

    const event = reqEvent(providerID)
    const { result: thrown, output } = await captured(() => rejectionOf(hooks.get("http.request")(event)))

    // The typed refusal, naming the pool file, the index and the reason class.
    const pool = getPool(providerID)
    assert.deepEqual(pool.accounts, [], "no partial pool: the good entry beside the bad one is not served")
    assert.deepEqual(pool.loadFailure, { kind: "invalid-key", detail: `entry 1 (${reason})` })
    assert.equal(event.request.headers.get("authorization"), null, "no request goes out authenticated from a refused pool")
    assert.ok(thrown.message.includes(`provider "${providerID}"`), thrown.message)
    assert.ok(thrown.message.includes(`pool file ${pathOf(providerID)}`), thrown.message)
    assert.ok(thrown.message.includes(`has an invalid apiKey: entry 1 (${reason}) (never echoed); fix or re-derive it`), thrown.message)
    assertAttributedOnce(thrown.message, "thrown refusal")

    const refusal = readLog().find((l) => l.event === "request_error" && l.scope === "pool_load" && l.providerID === providerID)
    assert.ok(refusal, "the refusal is logged")
    assert.equal(refusal.cause, "invalid-key")
    assert.equal(refusal.path, pathOf(providerID))
    assert.equal(refusal.detail, `entry 1 (${reason})`)
    const resolveLine = readLog().find((l) => l.event === "request_error" && l.scope === "resolve" && l.providerID === providerID)
    assert.equal(resolveLine.error, thrown.message, "the logged text is the thrown text")

    for (const candidate of [bad, good]) assertNoLeakAnywhere(`${name}`, candidate, thrown, output)
  })
})

test("a refused pool stays refused until the file changes; the fixed file is then served", async () => {
  const providerID = "zai-max-leak-refuse-fixed"
  const bad = makeKey(60, "\n")
  writePool(providerID, [{ label: "only", apiKey: bad }])
  await rejectionOf(hooks.get("http.request")(reqEvent(providerID)))
  await rejectionOf(hooks.get("http.request")(reqEvent(providerID)))
  const fixed = makeKey(61)
  writePool(providerID, [{ label: "only", apiKey: fixed }])
  utimesSync(pathOf(providerID), new Date(), new Date(Date.now() + 120000))
  const event = reqEvent(providerID)
  await hooks.get("http.request")(event)
  assert.equal(event.request.headers.get("authorization"), `Bearer ${fixed}`)
})

// ------------------------------------- 2. request-time auth catch scrub

const REASON = "invalid-header-value"

// Each variant builds an error carrying the (valid pool) key somewhere.
const AUTH_THROWS = [
  { name: "a TypeError whose message embeds the key", make: (key) => () => new TypeError(`Headers.set: "Bearer ${key}" is an invalid header value.`) },
  {
    name: "a 3-deep cause chain with the key only at the bottom",
    make: (key) => () => new Error("outer failure", { cause: new Error("middle failure", { cause: new TypeError(`bottom of chain: ${key}`) }) }),
  },
  { name: "a thrown non-Error string", make: (key) => () => `not an Error: Bearer ${key}` },
  { name: "an AggregateError holding the key", make: (key) => () => new AggregateError([new Error(`inner ${key}`)], `aggregate ${key}`) },
]

AUTH_THROWS.forEach(({ name, make }, i) => {
  test(`auth catch (${name}): names provider, label, index, pool file and reason - and no key text`, async () => {
    const providerID = `zai-max-leak-auth-${i}`
    const key = makeKey(70 + i)
    writePool(providerID, [{ label: "label-zero", apiKey: key }])
    const event = reqEventWithThrowingHeaders(providerID, make(key))
    const { result: thrown, output } = await captured(() => rejectionOf(hooks.get("http.request")(event)))

    assert.equal(
      thrown.message,
      `zai-multi-account: http.request auth failed for provider "${providerID}": the apiKey of account "label-zero" (index 0 in ${pathOf(providerID)}) ` +
        `is not a valid Authorization header value (reason: ${REASON}); fix or re-derive the pool file`,
    )
    assertAttributedOnce(thrown.message, "thrown auth failure")
    const logged = readLog().find((l) => l.event === "request_error" && l.scope === "auth" && l.providerID === providerID)
    assert.ok(logged, "the auth failure is logged")
    assert.equal(logged.error, thrown.message, "the logged text is the thrown text")
    assertAttributedOnce(logged.error, "logged auth failure")
    assertNoLeakAnywhere(name, key, thrown, output)
  })
})

test("auth catch names the zero-based pool index of the key actually in use (second entry after the first is disabled)", async () => {
  const providerID = "zai-max-leak-auth-index"
  const first = makeKey(80)
  const second = makeKey(81)
  writePool(providerID, [{ label: "label-zero", apiKey: first }, { label: "label-one", apiKey: second }])
  const warm = reqEvent(providerID)
  await hooks.get("http.request")(warm)
  await hooks.get("http.response")(resEvent(warm, 401)) // hard-disables entry 0
  const event = reqEventWithThrowingHeaders(providerID, () => new TypeError(`Headers.set: "Bearer ${second}" is an invalid header value.`))
  const { result: thrown, output } = await captured(() => rejectionOf(hooks.get("http.request")(event)))
  assert.ok(thrown.message.includes(`the apiKey of account "label-one" (index 1 in ${pathOf(providerID)})`), thrown.message)
  assert.ok(thrown.message.includes(`reason: ${REASON}`), thrown.message)
  // The warm-up request and the rotation log each key's masked tail in keyPrefix; nothing else of either key may appear.
  assertNoLeakAnywhere("second entry", second, thrown, output, { logMayCarryMaskedTail: true })
  assertNoLeakAnywhere("first entry", first, thrown, output, { logMayCarryMaskedTail: true })
})

// ------------------------------------------------ 3. positive control

test("positive control: a well-formed key authenticates, and logs only its masked tail", async () => {
  const providerID = "zai-max-leak-control"
  const key = makeKey(90)
  assert.ok(chars(key).length >= MASK_MIN_LENGTH, "fixture precondition: long enough to show a tail")
  writePool(providerID, [{ label: "control", apiKey: key }])
  const event = reqEvent(providerID)
  const { output } = await captured(() => hooks.get("http.request")(event))
  assert.equal(event.request.headers.get("authorization"), `Bearer ${key}`)
  const line = readLog().find((l) => l.event === "http.request" && l.providerID === providerID)
  assert.equal(line.keyPrefix, `****...${chars(key).slice(-MASK_VISIBLE_CHARS).join("")}`)
  assertNoKeyIn("control log (tail allowed in keyPrefix only)", key, logTextWithoutKeyPrefix())
  assertNoKeyIn("control stdout/stderr", key, output)
  assert.ok(!readLogText().includes(leading4(key)), "no leading fragment of the key in the log")
})

// -------------------------------------------------- 4. the choke points

test("the choke points scrub a registered key: pluginError, errText, ConfigError", async () => {
  const providerID = "zai-max-leak-choke"
  const key = makeKey(95, "\n")
  writePool(providerID, [{ label: "c", apiKey: key }])
  await rejectionOf(hooks.get("http.request")(reqEvent(providerID))) // registers the (refused) key
  const embedded = `boom ${key} and Bearer ${key}`
  const built = [
    ["pluginError", pluginError(embedded)],
    ["ConfigError", new config.ConfigError(embedded)],
  ]
  for (const [name, err] of built) {
    assert.ok(err.message.startsWith("zai-multi-account: "), name)
    for (const [artifact, text] of errorArtifacts(err)) assertNoKeyIn(`${name} ${artifact}`, key, text)
  }
  assertNoKeyIn("errText(Error)", key, errText(new TypeError(embedded)))
  assertNoKeyIn("errText(string)", key, errText(embedded))
  assertNoKeyIn("errText(cause chain top)", key, errText(new Error("", { cause: new Error(embedded) })))
})

test("an UNREGISTERED credential in Bearer form is still scrubbed by the choke point", () => {
  const unregistered = makeKey(96)
  assert.ok(!pluginError(`oops Bearer ${unregistered} tail`).message.includes(unregistered))
  assert.ok(!errText(new Error(`oops Bearer ${unregistered}`)).includes(unregistered))
})

// ---------------------------------------------- 5. property: every event

function sourceFiles() {
  return ["index.js", ...readdirSync(join(REPO, "src")).filter((f) => f.endsWith(".js")).map((f) => `src/${f}`)]
}
const sources = new Map(sourceFiles().map((file) => [file, readFileSync(join(REPO, file), "utf-8")]))

// logLine(...) call sites, counted in code (comments skipped) so that a new
// call site can never go unexamined. A site is LITERAL when it opens with
// `logLine({ event: "<name>"`; every other site must be named in
// NON_LITERAL_SITES with the reason it is safe to enumerate by its source.
const NON_LITERAL_SITES = [
  {
    file: "index.js",
    startsWith: "logLine({ ...log,",
    reason: "retry hook: the decision log object is built by decideRetry in src/holds.js, whose event names are literals the scan also collects; the end-to-end retry test drives this exact site",
  },
]

function logLineCallSites() {
  const literal = []
  const nonLiteral = []
  for (const [file, text] of sources) {
    const code = codeLines(text).map((l) => l.text).join("\n")
    for (const match of code.matchAll(/\blogLine\(/g)) {
      const before = code.slice(Math.max(0, match.index - 9), match.index)
      if (/function\s$/.test(before)) continue // the definition, not a call
      const snippet = code.slice(match.index, match.index + 60)
      ;(/^logLine\(\{\s*event:\s*"/.test(snippet) ? literal : nonLiteral).push({ file, snippet })
    }
  }
  return { literal, nonLiteral }
}

// Every event name that appears as a string literal in the shipped sources:
// the logLine literal sites plus the log objects src/holds.js hands back.
function discoveredEvents() {
  const names = new Set()
  for (const text of sources.values()) {
    for (const { text: code } of codeLines(text)) {
      for (const match of code.matchAll(/\bevent:\s*"([^"]+)"/g)) names.add(match[1])
    }
  }
  return { names: [...names].sort(), sites: logLineCallSites() }
}

test("the call-site scan is exhaustive: literal sites plus the named non-literal sites account for EVERY logLine( call in the shipped sources", () => {
  const { literal, nonLiteral } = logLineCallSites()
  assert.ok(literal.length > 0, "the scan must find literal call sites (it cannot silently go empty)")
  const unaccounted = nonLiteral.filter((site) => !NON_LITERAL_SITES.some((allowed) => allowed.file === site.file && site.snippet.startsWith(allowed.startsWith)))
  assert.deepEqual(unaccounted, [], `logLine call sites that are neither literal-event nor allowlisted (add the site to NON_LITERAL_SITES with a reason, or give it a literal event name):\n${JSON.stringify(unaccounted, null, 2)}`)
  for (const allowed of NON_LITERAL_SITES) {
    const hits = nonLiteral.filter((site) => site.file === allowed.file && site.snippet.startsWith(allowed.startsWith))
    assert.equal(hits.length, 1, `the allowlisted site ${allowed.file}: ${allowed.startsWith} must exist exactly once (${allowed.reason})`)
    assert.ok(allowed.reason.length > 0)
  }
  assert.equal(literal.length + NON_LITERAL_SITES.length, literal.length + nonLiteral.length, "every call is accounted for")
  // Every source file that imports logLine must actually call it: an import-only match would mean the scan lost a file.
  for (const [file, text] of sources) {
    if (!/import\s*\{[^}]*\blogLine\b/.test(text)) continue
    const calls = [...literal, ...nonLiteral].filter((site) => site.file === file).length
    assert.ok(calls > 0, `${file} imports logLine but the scan found no call sites in it`)
  }
})

test("the event-name scan covers every literal logLine event name (no hand-copied floor)", () => {
  const { names, sites } = discoveredEvents()
  const literalNames = new Set(sites.literal.map((site) => /event:\s*"([^"]+)"/.exec(site.snippet)?.[1]))
  assert.ok(literalNames.size > 0 && !literalNames.has(undefined), "every literal site yields an event name")
  for (const name of literalNames) assert.ok(names.includes(name), `the enumerated names must include ${name}`)
  assert.ok(names.length >= literalNames.size, "the union of event literals is at least the logLine literal set")
})

// Every field slot of a log line set to the malformed key, in every shape the
// plugin could plausibly hand to logLine.
function allSlots(key) {
  const chain = new Error("top", { cause: new Error("middle", { cause: new TypeError(`bottom ${key}`) }) })
  return {
    error: key,
    detail: `d ${key}`,
    message: `m ${key}`,
    path: `/p/${key}`,
    reason: key,
    label: key,
    nested: { deeper: { error: key, list: [key, { k: key }] } },
    array: [key, `x ${key}`, [key]],
    errorObject: new Error(`e ${key}`),
    errorWithCause: chain,
    aggregate: new AggregateError([new Error(key), `s ${key}`], `agg ${key}`),
    thrownString: key,
    [`k-${key}`]: "key-as-property-name",
    binary: Buffer.from(key),
  }
}

const PROPERTY_KEYS = [
  { name: "interior newline", key: makeKey(120, "\n") },
  { name: "NUL", key: makeKey(121, "\0") },
  { name: "CR", key: makeKey(122, "\r") },
  { name: "10k", key: makeLongKey(123) },
]

test("property: for EVERY logLine event name found in the shipped sources, no field slot leaks a registered malformed key (file sink)", async () => {
  const { names } = discoveredEvents()
  for (const { name: keyName, key } of PROPERTY_KEYS) {
    const providerID = `zai-max-leak-prop-${keyName.replace(/\W/g, "")}`
    writePool(providerID, [{ label: "prop", apiKey: key }])
    await rejectionOf(hooks.get("http.request")(reqEvent(providerID))) // the pool-load registers the key
    const { output } = await captured(async () => {
      for (const event of names) logLine({ event, providerID, ...allSlots(key) })
    })
    assertNoKeyIn(`${keyName}: file sink`, key, readLogText())
    assertNoKeyIn(`${keyName}: stdout/stderr`, key, output)
    const written = readLog().filter((l) => l.providerID === providerID && names.includes(l.event) && l.errorWithCause)
    assert.equal(written.length, names.length, `${keyName}: every event produced a line (redaction must not silently drop them)`)
    assert.equal(written[0].errorWithCause.cause.cause.name, "TypeError", "Error cause chains serialize instead of collapsing to {}")
  }
})

test("property: the same holds for the stderr sink (no ZAI_MULTI_ACCOUNT_LOG)", async () => {
  const { names } = discoveredEvents()
  const key = makeKey(130, "\n")
  const providerID = "zai-max-leak-prop-stderr"
  writePool(providerID, [{ label: "prop", apiKey: key }])
  await rejectionOf(hooks.get("http.request")(reqEvent(providerID)))
  const { output } = await captured(() =>
    withEnv({ ZAI_MULTI_ACCOUNT_LOG: null }, async () => {
      for (const event of names) logLine({ event, providerID, ...allSlots(key) })
    }),
  )
  assert.ok(output.length > 0, "the stderr sink received the lines")
  assertNoKeyIn("stderr sink", key, output)
})

test("property: a throwing getter field is reported as unreadable and never leaks the key", async () => {
  const key = makeKey(131, "\n")
  const providerID = "zai-max-leak-prop-getter"
  writePool(providerID, [{ label: "prop", apiKey: key }])
  await rejectionOf(hooks.get("http.request")(reqEvent(providerID)))
  const hostile = { event: "hostile_getter", providerID }
  Object.defineProperty(hostile, "boom", { enumerable: true, get() { throw new Error(`getter ${key}`) } })
  const { output } = await captured(async () => assert.doesNotThrow(() => logLine(hostile)))
  assert.ok(readLog().some((l) => l.event === "hostile_getter"), "the line is written with the field marked unreadable")
  assertNoKeyIn("hostile getter log", key, readLogText())
  assertNoKeyIn("hostile getter output", key, output)
})

test("property: when redaction itself throws the line is dropped - fail CLOSED - never written from the raw object", async () => {
  const key = makeKey(132, "\n")
  const providerID = "zai-max-leak-prop-proxy"
  writePool(providerID, [{ label: "prop", apiKey: key }])
  await rejectionOf(hooks.get("http.request")(reqEvent(providerID))) // registers the refused key
  // redactValue throws on this value (its Error check reads the prototype), yet JSON.stringify of the SAME value
  // succeeds and would carry the key: only a logger that fails closed survives it.
  const hostile = new Proxy({ leaked: key }, { getPrototypeOf() { throw new Error(`prototype read ${key}`) } })
  const rawJson = JSON.stringify({ nested: hostile })
  assert.ok(rawJson.includes(JSON.stringify(key).slice(1, -1)), "precondition: the unredacted serialization WOULD contain the key")
  const before = readLog().length
  const { output } = await captured(async () => assert.doesNotThrow(() => logLine({ event: "hostile_proxy", providerID, nested: hostile })))
  assert.equal(readLog().length, before, "no line at all is written when redaction fails")
  assert.ok(!readLog().some((l) => l.event === "hostile_proxy"), "the line is dropped")
  assertNoKeyIn("dropped line log", key, readLogText())
  assertNoKeyIn("dropped line output", key, output)
})

test("the real retry hook's log line (the spread call site in index.js) scrubs a registered key carried in a field", async () => {
  const providerID = "zai-max-leak-retry"
  const key = makeKey(141, "\n")
  writePool(providerID, [{ label: "retry", apiKey: key }])
  await rejectionOf(hooks.get("http.request")(reqEvent(providerID))) // the refused pool registers the key
  const { output } = await captured(async () => {
    for (const status of [429, 401, 500]) {
      const event = {
        sessionID: `sess-${key}`,
        agent: "build",
        model: { providerID, id: "glm-5.3-flash", variant: "default" },
        error: { type: "provider.rate-limit", message: `upstream said ${key}`, status },
        attempt: 2,
        decision: undefined,
      }
      await hooks.get("retry")(event)
    }
  })
  const retryLines = readLog().filter((l) => l.providerID === providerID && l.attempt === 2)
  assert.ok(retryLines.length >= 3, `the retry hook logged ${retryLines.length} lines through the real call site`)
  assert.ok(retryLines.every((l) => l.sessionID === "sess-[REDACTED]"), JSON.stringify(retryLines.map((l) => l.sessionID)))
  assertNoKeyIn("retry log", key, readLogText())
  assertNoKeyIn("retry output", key, output)
})

// ------------------------------- structural choke-point assertions (source)

// A source line outside a comment. A trailing code-then-comment line is kept
// whole (a violation named in a trailing comment fails loudly rather than
// hiding).
function codeLines(text) {
  const lines = text.split("\n")
  const out = []
  let inBlock = false
  lines.forEach((line, i) => {
    const trimmed = line.trim()
    if (inBlock) {
      if (trimmed.includes("*/")) inBlock = false
      return
    }
    if (trimmed.startsWith("/*")) {
      if (!trimmed.includes("*/")) inBlock = true
      return
    }
    if (trimmed.startsWith("//") || trimmed.startsWith("*")) return
    out.push({ line: i + 1, text: line })
  })
  return out
}

function occurrencesOf(pattern, { allowedFiles }) {
  const offenders = []
  const allowedHits = []
  for (const [file, text] of sources) {
    for (const { line, text: code } of codeLines(text)) {
      if (!pattern.test(code)) continue
      ;(allowedFiles.includes(file) ? allowedHits : offenders).push(`${file}:${line}: ${code.trim()}`)
    }
  }
  return { offenders, allowedHits }
}

test("structure: the only output sink in shipped source is src/log.js (appendFileSync, process.stdout/stderr, console.*, other writers)", () => {
  const sinks = /\bappendFileSync\b|\bappendFile\b|\bwriteFileSync\b|\bwriteFile\b|\bcreateWriteStream\b|\bwriteSync\b|process\.stderr|process\.stdout|\bconsole\./
  const { offenders, allowedHits } = occurrencesOf(sinks, { allowedFiles: ["src/log.js"] })
  assert.deepEqual(offenders, [], `output sinks outside src/log.js:\n${offenders.join("\n")}`)
  assert.ok(allowedHits.length >= 2, "the scan must see the sinks it is policing in src/log.js")
})

test("structure: there is no separate audit-log sink - the JSONL log is the only file the plugin writes", () => {
  const { offenders } = occurrencesOf(/\bappendFileSync\b|\bwriteFileSync\b|\bwriteFile\b|\bcreateWriteStream\b|\bopenSync\b/, { allowedFiles: ["src/log.js"] })
  assert.deepEqual(offenders, [], `file-writing outside src/log.js:\n${offenders.join("\n")}`)
  const logText = sources.get("src/log.js")
  assert.equal(logText.split("appendFileSync(").length - 1, 1, "src/log.js has exactly one file sink")
})

test("structure: every Error construction is in src/log.js (pluginError) or src/config.js (ConfigError)", () => {
  const { offenders, allowedHits } = occurrencesOf(/\bnew\s+(?:Error|TypeError|RangeError|SyntaxError|EvalError|URIError|AggregateError)\s*\(|\bextends\s+\w*Error\b/, { allowedFiles: ["src/log.js", "src/config.js"] })
  assert.deepEqual(offenders, [], `Error construction outside the scrubbed choke points:\n${offenders.join("\n")}`)
  assert.ok(allowedHits.length >= 2, "the scan must see pluginError and ConfigError")
})

test("structure: no .stack/.cause/JSON.stringify(err formatting exists outside src/redact.js and src/log.js", () => {
  const { offenders } = occurrencesOf(/\.stack\b|\.cause\b|JSON\.stringify\(\s*(?:err|error|e)\b/, { allowedFiles: ["src/redact.js", "src/log.js"] })
  assert.deepEqual(offenders, [], `raw error formatting outside the choke points:\n${offenders.join("\n")}`)
})

test("structure: error text reaches logs and thrown errors only through errText/pluginError (no raw err.message interpolation)", () => {
  const { offenders } = occurrencesOf(/\b(?:err|error|e)\.message\b/, { allowedFiles: ["src/log.js", "src/redact.js"] })
  assert.deepEqual(offenders, [], `raw .message use outside the choke points:\n${offenders.join("\n")}`)
})

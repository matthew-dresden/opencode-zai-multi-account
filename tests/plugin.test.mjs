// Integration tests: real hook sequences through setup(ctx), mock
// Request/Response surfaces, two providers (zai-max-brim, zai-max-accordion)
// with isolated pools. Covers per-provider auth injection, 401/403 disable +
// rotation, 429 cooldown + Retry-After hold-and-resume, CONCURRENT provider
// isolation, empty-pool fail-fast error contract, budgets, the /coding/
// gate, guarded hooks, and correlation.
//
// All waits are condition-polled or asserted as decision delay VALUES; the
// only real-time hold is the all-cooling request hold, budgeted to a few
// tens of milliseconds. No sleeps.
import { test, after } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync, readFileSync, rmSync, utimesSync, mkdirSync, chmodSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { withEnv } from "./helpers/env.mjs"
import { assertAttributedOnce } from "./helpers/attribution.mjs"
import { rejectionOf } from "./helpers/rejection.mjs"

const work = mkdtempSync(join(tmpdir(), "zma-plugin-test-"))
const LOG = join(work, "plugin.log")
const CODING_URL = "https://api.z.ai/api/coding/paas/v4/chat/completions"
const NON_CODING_URL = "https://api.z.ai/api/paas/v4/chat/completions"

process.env.ZAI_ACCOUNTS_DIR = work
process.env.ZAI_MULTI_ACCOUNT_LOG = LOG
process.env.ZAI_QUOTA_POLL_MS = "10"
process.env.ZAI_QUOTA_WAIT_MAX_MS = "100000"
process.env.ZAI_MAX_RETRY_ATTEMPTS = "24"
process.env.ZAI_ROTATE_COOLDOWN_MS = "40"
delete process.env.ZAI_QUOTA_WAIT_DISABLED

const { pathOf } = await import("../src/pool.js")
const mod = await import("../index.js")
const { ConfigError } = await import("../src/config.js")

function writePool(providerID, accounts) {
  const path = pathOf(providerID)
  writeFileSync(path, JSON.stringify({ accounts }))
  utimesSync(path, new Date(), new Date(Date.now() + 60000)) // deterministic mtime bump
}

function makeCtx() {
  const hooks = new Map()
  return {
    ctx: {
      session: {
        hook: async (name, cb, opts) => {
          hooks.set(name, { cb, opts })
          return { dispose: async () => hooks.delete(name) }
        },
      },
    },
    hooks,
  }
}

const cleanups = []
const { ctx, hooks } = makeCtx()
cleanups.push(await mod.default.setup(ctx))
after(() => {
  for (const cleanup of cleanups) {
    try {
      cleanup()
    } catch {}
  }
  rmSync(work, { recursive: true, force: true })
})

function readLog() {
  try {
    return readFileSync(LOG, "utf-8").trim().split("\n").filter((l) => l.length > 0).map((l) => JSON.parse(l))
  } catch {
    return []
  }
}

function reqEvent(providerID, url = CODING_URL, body = { model: "glm-5.3-flash", messages: [] }, sessionID = "s1") {
  return {
    sessionID,
    agent: "build",
    model: { providerID, id: "glm-5.3-flash", variant: "default" },
    kind: "primary",
    request: new Request(url, { method: "POST", body: JSON.stringify(body) }),
  }
}

function resEvent(event, status, headers = {}) {
  return {
    sessionID: event.sessionID,
    agent: "build",
    model: event.model,
    kind: event.kind,
    request: event.request,
    response: new Response("{}", { status, headers }),
  }
}

function retryEvent(event, status, attempt) {
  return {
    sessionID: event.sessionID,
    agent: "build",
    model: event.model,
    error: {
      type: status === 401 || status === 403 ? "provider.auth" : "provider.rate-limit",
      message: "x",
      status,
    },
    attempt,
    decision: undefined,
  }
}

// --- auth injection per provider ---

test("each provider injects its own pool key; pools are isolated per provider id", async () => {
  writePool("zai-max-brim", [{ label: "b1", type: "plan", apiKey: "brim-key-alpha-001" }, { label: "b2", type: "plan", apiKey: "brim-key-beta-0002" }])
  writePool("zai-max-accordion", [{ label: "a1", type: "plan", apiKey: "acco-key-alpha-001" }])

  const brim = reqEvent("zai-max-brim")
  await hooks.get("http.request").cb(brim)
  assert.equal(brim.request.headers.get("authorization"), "Bearer brim-key-alpha-001")

  const accordion = reqEvent("zai-max-accordion")
  await hooks.get("http.request").cb(accordion)
  assert.equal(accordion.request.headers.get("authorization"), "Bearer acco-key-alpha-001")

  const brimAgain = reqEvent("zai-max-brim")
  await hooks.get("http.request").cb(brimAgain)
  assert.equal(brimAgain.request.headers.get("authorization"), "Bearer brim-key-alpha-001", "brim's active key is unaffected by accordion traffic")
})

test("body rewrite runs through the hook: bundled profiles get the final word", async () => {
  const event = reqEvent("zai-max-brim", CODING_URL, { model: "glm-5.3-flash", messages: [], reasoning_effort: "low", temperature: 0.2 })
  const before = event.request
  await hooks.get("http.request").cb(event)
  assert.notEqual(event.request, before, "rewritten body must replace the request")
  const body = JSON.parse(await event.request.clone().text())
  assert.equal(body.reasoning_effort, "high")
  assert.equal(body.temperature, 1.0)
  assert.deepEqual(body.thinking, { type: "enabled" })
  assert.equal(event.request.headers.get("authorization"), "Bearer brim-key-alpha-001")
})

// --- host allowlist gate (fail-closed) ---
// The Authorization injection only applies to the z.ai hosts the provider
// config declares (https://api.z.ai/...); every other host passes through
// untouched, and unparseable URLs or missing hosts fail closed.

test("host allowlist: a non-z.ai host passes through untouched - no Authorization, no mutation", async () => {
  writePool("zai-max-hostgate", [{ label: "g1", type: "plan", apiKey: "gate-key-alpha-0001" }])
  const event = reqEvent("zai-max-hostgate", "https://evil.example.com/api/coding/paas/v4/chat/completions")
  const original = event.request
  await hooks.get("http.request").cb(event)
  assert.equal(event.request, original, "the request object must not be replaced")
  assert.equal(event.request.headers.get("authorization"), null, "a foreign host must never carry the Authorization header")
  assert.equal(
    await event.request.clone().text(),
    JSON.stringify({ model: "glm-5.3-flash", messages: [] }),
    "the body must pass through unmutated",
  )
  const skipped = readLog().find((l) => l.event === "auth_skipped" && l.providerID === "zai-max-hostgate" && l.reason === "host-not-allowed")
  assert.ok(skipped, "the skip must be logged loudly, never silently")
})

test("host allowlist: a lookalike subdomain is not the declared host", async () => {
  const event = reqEvent("zai-max-hostgate", "https://api.z.ai.evil.example.com/api/coding/paas/v4/chat/completions")
  await hooks.get("http.request").cb(event)
  assert.equal(event.request.headers.get("authorization"), null, "suffix matches must not pass the gate")
})

test("host allowlist: the declared z.ai host still injects", async () => {
  const coding = reqEvent("zai-max-hostgate", "https://api.z.ai/api/coding/paas/v4/chat/completions")
  await hooks.get("http.request").cb(coding)
  assert.equal(coding.request.headers.get("authorization"), "Bearer gate-key-alpha-0001")

  const nonCoding = reqEvent("zai-max-hostgate", "https://api.z.ai/api/paas/v4/chat/completions")
  await hooks.get("http.request").cb(nonCoding)
  assert.equal(nonCoding.request.headers.get("authorization"), "Bearer gate-key-alpha-0001", "both api.z.ai endpoint families inject")
})

test("host allowlist: gate sits before key resolution - a foreign host never trips the pool fail-fast", async () => {
  // zai-max-hostnokey has NO pool file: on a declared z.ai host the request
  // would fail fast (the error contract); on a foreign host the plugin does
  // not authenticate at all, so it must resolve untouched instead.
  const event = reqEvent("zai-max-hostnokey", "https://evil.example.com/api/coding/paas/v4/chat/completions")
  await hooks.get("http.request").cb(event)
  assert.equal(event.request.headers.get("authorization"), null, "no pool is consulted for a foreign host: no header either")
  const skipped = readLog().find((l) => l.event === "auth_skipped" && l.providerID === "zai-max-hostnokey")
  assert.ok(skipped, "the skip must be logged loudly, never silently")
})

test("host allowlist: unparseable URL or missing host fails closed - no injection, no throw", async () => {
  const garbage = { url: "not a url at all", headers: new Headers() }
  const garbageEvent = { ...reqEvent("zai-max-hostgate"), request: garbage }
  await hooks.get("http.request").cb(garbageEvent)
  assert.equal(garbage.headers.get("authorization"), null)

  const noHost = { url: "mailto:someone@example.com", headers: new Headers() }
  const noHostEvent = { ...reqEvent("zai-max-hostgate"), request: noHost }
  await hooks.get("http.request").cb(noHostEvent)
  assert.equal(noHost.headers.get("authorization"), null)

  const skips = readLog().filter((l) => l.event === "auth_skipped" && l.reason === "host-not-allowed")
  assert.ok(skips.length >= 2, "both fail-closed skips must be logged loudly")
})

// --- empty pool fail-fast (the error contract) ---

test("empty pool fails fast: error names provider, pool path, and the SSM command; nothing goes out", async () => {
  const event = reqEvent("zai-max-nosuch")
  await assert.rejects(
    hooks.get("http.request").cb(event),
    (err) => {
      assert.match(err.message, /zai-multi-account:/)
      assert.match(err.message, /provider "zai-max-nosuch" has no usable keys/)
      assert.match(err.message, /zai-accounts-zai-max-nosuch\.json/)
      assert.match(err.message, /aws ssm get-parameter --name \/brimcapitalgroup\/zai-max-nosuch\/api-key --with-decryption/)
      return true
    },
  )
  assert.equal(event.request.headers.get("authorization"), null, "no request may escape without credentials")
  const logged = readLog().find((l) => l.event === "request_error" && l.providerID === "zai-max-nosuch" && l.scope === "resolve")
  assert.ok(logged, "the fail-fast must be logged loudly")
})

// --- pool load failures name the real cause (not "missing or empty") ---

function writeRawPool(providerID, text) {
  const path = pathOf(providerID)
  writeFileSync(path, text)
  utimesSync(path, new Date(), new Date(Date.now() + 60000))
}

async function failFastError(providerID) {
  const event = reqEvent(providerID)
  let caught
  await hooks.get("http.request").cb(event).catch((err) => {
    caught = err
  })
  assert.ok(caught, `request for ${providerID} must fail fast`)
  assert.equal(event.request.headers.get("authorization"), null, "no request may escape without credentials")
  return caught.message
}

function errorMessageOf(fn) {
  try {
    fn()
  } catch (err) {
    return err.message
  }
  throw new Error("precondition: the syscall was expected to fail")
}

function assertFailFastContract(message, providerID) {
  assert.match(message, new RegExp(`provider "${providerID}" has no usable keys`))
  assert.ok(message.includes(pathOf(providerID)), "message must name the pool path")
  assert.match(message, new RegExp(`aws ssm get-parameter --name /brimcapitalgroup/${providerID}/api-key --with-decryption`))
}

test("corrupt pool file: fail-fast says corrupt (never 'missing or empty') and leaks no parser text", async () => {
  const id = "zai-max-corrupt"
  const bad = "key-leak-0002 is not json"
  let parserMessage
  try {
    JSON.parse(bad)
  } catch (err) {
    parserMessage = err.message
  }
  writeRawPool(id, bad)
  const message = await failFastError(id)
  assertFailFastContract(message, id)
  assert.ok(message.includes(`pool file ${pathOf(id)} is corrupt (not valid JSON); fix or re-derive it. Provision a key with:`), message)
  assert.doesNotMatch(message, /missing or empty/)
  assert.ok(!message.includes(parserMessage) && !message.includes("key-leak-0002"), "error text must not leak parser output or file content")
  const PARSER_FRAGMENTS = /Unexpected token|position \d+|in JSON/
  assert.doesNotMatch(message, PARSER_FRAGMENTS)
  const logged = readLog().find((l) => l.event === "request_error" && l.providerID === id && l.scope === "resolve")
  assert.ok(logged, "the fail-fast must be logged loudly")
  const serialized = JSON.stringify(logged)
  assert.ok(!serialized.includes("key-leak-0002"))
  assert.doesNotMatch(serialized, PARSER_FRAGMENTS)
})

test("unreadable pool file (path is a directory): fail-fast says unreadable with the errno code", async () => {
  const id = "zai-max-unreadable"
  mkdirSync(pathOf(id))
  const message = await failFastError(id)
  assertFailFastContract(message, id)
  const detail = errorMessageOf(() => readFileSync(pathOf(id), "utf-8"))
  assert.match(detail, /EISDIR/)
  assert.ok(message.includes(`pool file ${pathOf(id)} is unreadable (${detail}); check the path and its permissions. Provision a key with:`), message)
  assert.doesNotMatch(message, /missing or empty/)
})

test("pool directory without search permission (stat EACCES): fail-fast says unreadable, never 'missing or empty'", async () => {
  assert.notEqual(process.getuid(), 0, "precondition: root ignores directory permissions, so this test cannot prove anything as root")
  const id = "zai-max-eacces"
  const dir = join(work, "eacces-dir")
  mkdirSync(dir)
  chmodSync(dir, 0o000)
  process.env.ZAI_ACCOUNTS_DIR = dir
  try {
    const message = await failFastError(id)
    assertFailFastContract(message, id)
    const detail = errorMessageOf(() => statSync(pathOf(id)))
    assert.match(detail, /EACCES/)
    assert.ok(message.includes(`pool file ${pathOf(id)} is unreadable (${detail}); check the path and its permissions. Provision a key with:`), message)
    assert.doesNotMatch(message, /missing or empty/)
  } finally {
    chmodSync(dir, 0o700)
    process.env.ZAI_ACCOUNTS_DIR = work
  }
})

test("invalid-shape pool file: fail-fast says invalid shape", async () => {
  const id = "zai-max-badshape"
  writeRawPool(id, '{"accounts":"nope"}')
  const message = await failFastError(id)
  assertFailFastContract(message, id)
  assert.ok(
    message.includes(`pool file ${pathOf(id)} has an invalid shape (expected a JSON array of accounts or an object with an "accounts" array); fix or re-derive it. Provision a key with:`),
    message,
  )
  assert.doesNotMatch(message, /missing or empty/)
})

test("pool whose entries all lack a usable apiKey: fail-fast says N entries but none usable", async () => {
  const id = "zai-max-alldropped"
  writeRawPool(id, JSON.stringify({ accounts: [{ label: "a" }, { label: "b", apiKey: "" }, { label: "c", apiKey: 7 }] }))
  const message = await failFastError(id)
  assertFailFastContract(message, id)
  assert.ok(message.includes(`pool file ${pathOf(id)} has 3 entries but none has a usable apiKey (a non-empty string); fix or re-derive it. Provision a key with:`), message)
  assert.doesNotMatch(message, /missing or empty/)
  const dropped = readLog().find((l) => l.event === "pool_entries_dropped" && l.providerID === id)
  assert.ok(dropped, "the dropped entries must be logged")
  assert.deepEqual(dropped.droppedIndices, [0, 1, 2])
})

test("pool with exactly one unusable entry: fail-fast says 1 entries but none usable, not 'missing or empty'", async () => {
  const id = "zai-max-oneunusable"
  writeRawPool(id, JSON.stringify({ accounts: [{ label: "only", apiKey: "" }] }))
  const message = await failFastError(id)
  assertFailFastContract(message, id)
  assert.ok(message.includes(`pool file ${pathOf(id)} has 1 entries but none has a usable apiKey (a non-empty string); fix or re-derive it. Provision a key with:`), message)
  const dropped = readLog().filter((l) => l.event === "pool_entries_dropped" && l.providerID === id)
  assert.equal(dropped.length, 1)
  assert.deepEqual(dropped[0].droppedIndices, [0])
  assert.doesNotMatch(message, /missing or empty/)
})

test("a genuinely empty accounts list keeps the 'missing or empty' text", async () => {
  const id = "zai-max-emptylist"
  writeRawPool(id, '{"accounts":[]}')
  const message = await failFastError(id)
  assertFailFastContract(message, id)
  assert.ok(message.includes(`pool file ${pathOf(id)} is missing or empty. Provision a key with:`), message)
})

test("attribution: the thrown and the logged fail-fast error each carry the plugin prefix exactly once", async () => {
  const event = reqEvent("zai-max-nosuch-attrib")
  const thrown = await rejectionOf(hooks.get("http.request").cb(event))
  assertAttributedOnce(thrown.message, "thrown fail-fast error")
  const logged = readLog().filter((l) => l.event === "request_error" && l.providerID === "zai-max-nosuch-attrib" && l.scope === "resolve").pop()
  assert.ok(logged, "the fail-fast must be logged")
  assertAttributedOnce(logged.error, "logged fail-fast error")
  assert.equal(logged.error, thrown.message, "the logged text is the thrown text")
})

test("attribution: a malformed key is refused at pool load with the prefix exactly once, thrown and logged (superseded: it used to fail at header injection)", async () => {
  writePool("zai-max-badkey", [{ label: "k1", type: "plan", apiKey: "bad\nkey-material-1" }])
  const event = reqEvent("zai-max-badkey")
  const thrown = await rejectionOf(hooks.get("http.request").cb(event))
  assert.match(thrown.message, /provider "zai-max-badkey" has no usable keys: pool file .* has an invalid apiKey: entry 0 \(control-character\) \(never echoed\); fix or re-derive it/)
  assert.ok(!thrown.message.includes("key-material-1"), "no key text in the error")
  assertAttributedOnce(thrown.message, "thrown invalid-key refusal")
  const logged = readLog().filter((l) => l.event === "request_error" && l.providerID === "zai-max-badkey" && l.scope === "resolve").pop()
  assert.ok(logged, "the refusal must be logged")
  assertAttributedOnce(logged.error, "logged invalid-key refusal")
  assert.equal(logged.error, thrown.message, "the logged text is the thrown text")
})

test("attribution: a header-injection failure for a valid pool key carries the prefix exactly once, thrown and logged, without the underlying error text", async () => {
  writePool("zai-max-badheader", [{ label: "k1", type: "plan", apiKey: "header-key-material-1" }])
  const event = reqEvent("zai-max-badheader")
  Object.defineProperty(event.request, "headers", { value: { set() { throw new TypeError("host says no: header-key-material-1") }, get: () => null } })
  const thrown = await rejectionOf(hooks.get("http.request").cb(event))
  assert.match(thrown.message, /http\.request auth failed for provider "zai-max-badheader"/)
  assert.ok(!thrown.message.includes("host says no") && !thrown.message.includes("header-key-material-1"), thrown.message)
  assertAttributedOnce(thrown.message, "thrown auth-failure error")
  const logged = readLog().filter((l) => l.event === "request_error" && l.providerID === "zai-max-badheader" && l.scope === "auth").pop()
  assert.ok(logged, "the auth failure must be logged")
  assertAttributedOnce(logged.error, "logged auth-failure error")
  assert.equal(logged.error, thrown.message, "the logged text is the thrown text")
})

// --- 401/403 disable + rotation ---

test("401 disables the key, rotates, retries with delay 0; the next request carries the next key", async () => {
  writePool("zai-max-rot401", [{ label: "r1", apiKey: "rot1-key-alpha-001" }, { label: "r2", apiKey: "rot1-key-beta-0002" }])
  const event = reqEvent("zai-max-rot401")
  await hooks.get("http.request").cb(event)
  assert.equal(event.request.headers.get("authorization"), "Bearer rot1-key-alpha-001")

  await hooks.get("http.response").cb(resEvent(event, 401))
  const disabled = readLog().find((l) => l.event === "key_disabled" && l.providerID === "zai-max-rot401")
  assert.ok(disabled, "key_disabled must be logged")
  assert.equal(disabled.keyIndex, 0)

  const retry = retryEvent(event, 401, 2)
  await hooks.get("retry").cb(retry)
  assert.deepEqual(retry.decision, { retry: true, delay: 0 })
  const rotated = readLog().find((l) => l.event === "key_rotated" && l.providerID === "zai-max-rot401" && l.reason === "status 401")
  assert.ok(rotated, "key_rotated must be logged on the auth-error rotation")

  const next = reqEvent("zai-max-rot401")
  await hooks.get("http.request").cb(next)
  assert.equal(next.request.headers.get("authorization"), "Bearer rot1-key-beta-0002")
})

test("403 across the whole pool: retry surfaces the error, then the request path fails fast naming hard-disabled", async () => {
  writePool("zai-max-rot403", [{ label: "s1", apiKey: "rot3-key-alpha-001" }])
  const event = reqEvent("zai-max-rot403")
  await hooks.get("http.request").cb(event)
  await hooks.get("http.response").cb(resEvent(event, 403))
  const retry = retryEvent(event, 403, 2)
  await hooks.get("retry").cb(retry)
  assert.deepEqual(retry.decision, { retry: false })
  const exhausted = readLog().find((l) => l.event === "hold_exhausted" && l.providerID === "zai-max-rot403" && l.reason === "all-keys-disabled")
  assert.ok(exhausted, "hold_exhausted(all-keys-disabled) must be logged")

  const reissue = reqEvent("zai-max-rot403")
  const thrown = await rejectionOf(hooks.get("http.request").cb(reissue))
  assertAttributedOnce(thrown.message, "thrown hard-disabled error")
  assert.match(thrown.message, /zai-max-rot403/)
  assert.match(thrown.message, /all 1 keys are hard-disabled \(401\/403\)/)
  assert.match(thrown.message, /aws ssm get-parameter --name \/brimcapitalgroup\/zai-max-rot403\/api-key --with-decryption/)
  assert.equal(reissue.request.headers.get("authorization"), null)
  const logged = readLog().filter((l) => l.event === "request_error" && l.providerID === "zai-max-rot403" && l.scope === "resolve").pop()
  assert.ok(logged, "the hard-disabled failure must be logged")
  assertAttributedOnce(logged.error, "logged hard-disabled error")
  assert.equal(logged.error, thrown.message, "the logged text is the thrown text")
})

// --- 429 cooldown + Retry-After hold-and-resume ---

test("429 on a coding endpoint: cooldown, stash hold from Retry-After, decision delay, then rotation", async (t) => {
  writePool("zai-max-rot429", [{ label: "t1", apiKey: "rot4-key-alpha-001" }, { label: "t2", apiKey: "rot4-key-beta-0002" }])
  // The clock is frozen (Date only; no timers to tick in this flow): the
  // cooldown set at the 429 cannot expire before the next request, so the
  // rotation assertion is deterministic (AzDO #2980 flake 2).
  t.mock.timers.enable({ apis: ["Date"], now: 1000000 })
  const event = reqEvent("zai-max-rot429")
  await hooks.get("http.request").cb(event)
  assert.equal(event.request.headers.get("authorization"), "Bearer rot4-key-alpha-001")

  await hooks.get("http.response").cb(resEvent(event, 429, { "retry-after": "0.03" }))
  const cooled = readLog().find((l) => l.event === "key_cooldown" && l.providerID === "zai-max-rot429")
  assert.ok(cooled, "key_cooldown must be logged")
  const started = readLog().find((l) => l.event === "hold_start" && l.providerID === "zai-max-rot429")
  assert.ok(started, "hold_start must be logged")
  assert.equal(started.holdMs, 30, "Retry-After 0.03s must stash a 30ms hold")
  assert.equal(started.source, "retry-after")

  const retry = retryEvent(event, 429, 2)
  await hooks.get("retry").cb(retry)
  assert.deepEqual(retry.decision, { retry: true, delay: 30 }, "the decision delay is the server-derived hold")
  const resumed = readLog().filter((l) => l.event === "hold_resume" && l.providerID === "zai-max-rot429" && l.reason === "quota-hold")
  assert.equal(resumed.length, 1)
  assert.equal(resumed[0].heldMs, 30)

  const next = reqEvent("zai-max-rot429")
  await hooks.get("http.request").cb(next)
  assert.equal(next.request.headers.get("authorization"), "Bearer rot4-key-beta-0002", "cooled key rotates on the next request")
})

test("429 with no Retry-After stashes the configured poll interval", async () => {
  writePool("zai-max-poll429", [{ label: "p1", apiKey: "poll-key-alpha-01" }])
  const event = reqEvent("zai-max-poll429")
  await hooks.get("http.request").cb(event)
  await hooks.get("http.response").cb(resEvent(event, 429))
  const started = readLog().filter((l) => l.event === "hold_start" && l.providerID === "zai-max-poll429").pop()
  assert.equal(started.holdMs, 10, "no Retry-After: the ZAI_QUOTA_POLL_MS interval is stashed")
  assert.equal(started.source, "poll")
})

test("non-coding 429: key cooldowns and rotates but the hold machinery stays out (host default)", async (t) => {
  writePool("zai-max-gate", [{ label: "g1", apiKey: "gate-key-alpha-01" }, { label: "g2", apiKey: "gate-key-beta-0002" }])
  // The clock is frozen (Date only): the cooldown set at the 429 cannot
  // expire before the next request, so the rotation assertion is
  // deterministic (AzDO #2980 flake 2).
  t.mock.timers.enable({ apis: ["Date"], now: 1000000 })
  const event = reqEvent("zai-max-gate", NON_CODING_URL)
  await hooks.get("http.request").cb(event)
  await hooks.get("http.response").cb(resEvent(event, 429))
  const cooled = readLog().find((l) => l.event === "key_cooldown" && l.providerID === "zai-max-gate")
  assert.ok(cooled, "cooldown bookkeeping still applies to any endpoint")
  const noHold = readLog().find((l) => l.event === "quota_429_no_hold" && l.providerID === "zai-max-gate")
  assert.ok(noHold, "the non-subscription gate must be logged")
  assert.equal(noHold.reason, "non-subscription-endpoint")

  const retry = retryEvent(event, 429, 2)
  await hooks.get("retry").cb(retry)
  assert.equal(retry.decision, undefined, "no stash means no forced retry: the host default applies")

  const next = reqEvent("zai-max-gate", NON_CODING_URL)
  await hooks.get("http.request").cb(next)
  assert.equal(next.request.headers.get("authorization"), "Bearer gate-key-beta-0002")
})

// --- CONCURRENT isolation: a hold on one provider must never delay another ---

test("concurrent holds: provider A's 80ms hold never leaks into provider B's 10ms hold (either order)", async () => {
  writePool("zai-max-iso-brim", [{ label: "i1", apiKey: "isoB-key-alpha-01" }])
  writePool("zai-max-iso-acc", [{ label: "i2", apiKey: "isoA-key-alpha-01" }])

  const brim = reqEvent("zai-max-iso-brim", CODING_URL, { model: "glm-5.3-flash", messages: [] }, "iso-sess")
  await hooks.get("http.request").cb(brim)
  await hooks.get("http.response").cb(resEvent(brim, 429, { "retry-after": "0.08" }))
  const startedBrim = readLog().filter((l) => l.event === "hold_start" && l.providerID === "zai-max-iso-brim").pop()
  assert.equal(startedBrim.holdMs, 80)

  const accordion = reqEvent("zai-max-iso-acc", CODING_URL, { model: "glm-5.3-flash", messages: [] }, "iso-sess")
  await hooks.get("http.request").cb(accordion)
  await hooks.get("http.response").cb(resEvent(accordion, 429))
  const startedAcc = readLog().filter((l) => l.event === "hold_start" && l.providerID === "zai-max-iso-acc").pop()
  assert.equal(startedAcc.holdMs, 10, "accordion's hold falls back to the poll interval")

  // Accordion (the smaller hold) retries FIRST: its decision must use its
  // own 10ms stash - and brim's retry afterwards must still carry the full
  // 80ms (the v1 module-global stash would have been overwritten).
  const retryAcc = retryEvent(accordion, 429, 2)
  await hooks.get("retry").cb(retryAcc)
  assert.deepEqual(retryAcc.decision, { retry: true, delay: 10 })

  const retryBrim = retryEvent(brim, 429, 2)
  await hooks.get("retry").cb(retryBrim)
  assert.deepEqual(retryBrim.decision, { retry: true, delay: 80 }, "brim's hold must be untouched by accordion's earlier retry")

  // Accumulation stays per provider too.
  const retryBrim2 = retryEvent(brim, 429, 3)
  await hooks.get("retry").cb(retryBrim2)
  assert.deepEqual(retryBrim2.decision, { retry: true, delay: 80 })
  const resumed = readLog().filter((l) => l.event === "hold_resume" && l.providerID === "zai-max-iso-brim" && l.reason === "quota-hold")
  assert.equal(resumed[1].heldMs, 160, "brim accumulates its own heldMs across retries")

  const resumedAcc = readLog().filter((l) => l.event === "hold_resume" && l.providerID === "zai-max-iso-acc" && l.reason === "quota-hold")
  assert.equal(resumedAcc[0].heldMs, 10, "accordion accumulates independently")
})

// --- budgets ---

test("ZAI_QUOTA_WAIT_MAX_MS caps total hold: retries shrink, then the error surfaces", async () => {
  writePool("zai-max-cap", [{ label: "c1", apiKey: "cap-key-alpha-001" }])
  process.env.ZAI_QUOTA_WAIT_MAX_MS = "30"
  try {
    const event = reqEvent("zai-max-cap", CODING_URL, { model: "glm-5.3-flash", messages: [] }, "cap-sess")
    await hooks.get("http.request").cb(event)
    await hooks.get("http.response").cb(resEvent(event, 429)) // no header: poll 10ms

    const decisions = []
    for (let attempt = 2; attempt <= 6; attempt++) {
      const retry = retryEvent(event, 429, attempt)
      await hooks.get("retry").cb(retry)
      decisions.push({ attempt, decision: retry.decision })
    }
    assert.deepEqual(decisions[0].decision, { retry: true, delay: 10 })
    assert.deepEqual(decisions[1].decision, { retry: true, delay: 10 })
    assert.deepEqual(decisions[2].decision, { retry: true, delay: 10 }, "30ms held exactly at the cap boundary")
    assert.deepEqual(decisions[3].decision, { retry: false }, "past the cap the error surfaces")
    assert.deepEqual(decisions[4].decision, { retry: false })
    const exhausted = readLog().filter((l) => l.event === "hold_exhausted" && l.providerID === "zai-max-cap" && l.reason === "wait-cap")
    assert.ok(exhausted.length >= 1)
    assert.equal(exhausted[0].capMs, 30)
  } finally {
    process.env.ZAI_QUOTA_WAIT_MAX_MS = "100000"
  }
})

test("ZAI_MAX_RETRY_ATTEMPTS tightens the attempt bound", async () => {
  writePool("zai-max-attempts", [{ label: "m1", apiKey: "att-key-alpha-001" }])
  process.env.ZAI_MAX_RETRY_ATTEMPTS = "2"
  try {
    const event = reqEvent("zai-max-attempts", CODING_URL, { model: "glm-5.3-flash", messages: [] }, "att-sess")
    await hooks.get("http.request").cb(event)
    await hooks.get("http.response").cb(resEvent(event, 429, { "retry-after": "0.01" }))

    const retry2 = retryEvent(event, 429, 2)
    await hooks.get("retry").cb(retry2)
    assert.deepEqual(retry2.decision, { retry: true, delay: 10 }, "attempt 2 is within the bound")

    const retry3 = retryEvent(event, 429, 3)
    await hooks.get("retry").cb(retry3)
    assert.deepEqual(retry3.decision, { retry: false }, "attempt 3 exceeds the bound")
    const exhausted = readLog().filter((l) => l.event === "hold_exhausted" && l.providerID === "zai-max-attempts" && l.reason === "attempt-bound")
    assert.ok(exhausted.length >= 1)
    assert.equal(exhausted[exhausted.length - 1].maxAttempts, 2)
  } finally {
    process.env.ZAI_MAX_RETRY_ATTEMPTS = "24"
  }
})

// --- all-keys-cooling request hold (mocked clock; no real sleeps) ---

// Runs a hook promise concurrently with a mock-timer tick loop: the
// in-hook hold sleeps on setTimeout, so the mocked clock must advance
// while the hook is pending. The loop ticks 5ms at a time and pumps the
// event loop with setImmediate until the hook settles (bounded guard,
// never a sleep, never a retry).
async function settleHookUnderMockedClock(t, hookPromise) {
  let settled = false
  hookPromise.then(() => { settled = true }, () => { settled = true })
  let guard = 0
  while (!settled) {
    guard += 1
    if (guard > 10000) throw new Error("hook never settled under the mocked clock")
    t.mock.timers.tick(5)
    await new Promise((r) => setImmediate(r))
  }
}

test("all keys cooling: the request holds until cooldown expiry and never goes out unauthenticated", async (t) => {
  writePool("zai-max-coolhold", [{ label: "h1", apiKey: "cool-key-alpha-01" }])
  await withEnv({ ZAI_ROTATE_COOLDOWN_MS: "60", ZAI_QUOTA_POLL_MS: "5" }, async () => {
    // The whole flow runs on the mocked clock (writePool stayed on the real
    // clock: mtimes do not care): the cooldown set at the 429 and the
    // in-hook hold both advance only via tick, deterministically.
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000000 })
    const event = reqEvent("zai-max-coolhold", CODING_URL, { model: "glm-5.3-flash", messages: [] }, "cool-sess")
    await hooks.get("http.request").cb(event)
    assert.equal(event.request.headers.get("authorization"), "Bearer cool-key-alpha-01")
    await hooks.get("http.response").cb(resEvent(event, 429, { "retry-after": "0.005" }))
    const retry = retryEvent(event, 429, 2)
    await hooks.get("retry").cb(retry)
    assert.deepEqual(retry.decision, { retry: true, delay: 5 })

    // The re-issue arrives while the only key is still cooling (60ms
    // cooldown): the hook must hold (latency) and then go out authenticated.
    // Elapsed measures MOCKED time: the hold covers the full cooldown
    // window, exactly.
    const reissue = reqEvent("zai-max-coolhold", CODING_URL, { model: "glm-5.3-flash", messages: [] }, "cool-sess")
    const held = hooks.get("http.request").cb(reissue)
    await settleHookUnderMockedClock(t, held)
    await held
    const elapsed = Date.now() - 1000000
    assert.ok(elapsed >= 60, `all-cooling request must hold the full 60ms cooldown, saw ${elapsed}ms of mocked time`)
    assert.equal(reissue.request.headers.get("authorization"), "Bearer cool-key-alpha-01")
    const holdStart = readLog().filter((l) => l.event === "hold_start" && l.providerID === "zai-max-coolhold" && l.reason === "all-keys-cooling")
    assert.ok(holdStart.length >= 1, "the in-request hold must be logged")
    const resumed = readLog().filter((l) => l.event === "hold_resume" && l.providerID === "zai-max-coolhold" && l.reason === "cooldown-expired")
    assert.ok(resumed.length >= 1, "the hold resume must be logged")
  })
})

test("all keys cooling past the budget: the request fails fast naming the state and next usable time", async (t) => {
  writePool("zai-max-coolcap", [{ label: "x1", apiKey: "coolcap-key-alph" }])
  await withEnv({ ZAI_ROTATE_COOLDOWN_MS: "60000", ZAI_QUOTA_WAIT_MAX_MS: "25" }, async () => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000000 })
    const event = reqEvent("zai-max-coolcap", CODING_URL, { model: "glm-5.3-flash", messages: [] }, "cap2-sess")
    await hooks.get("http.request").cb(event)
    await hooks.get("http.response").cb(resEvent(event, 429))

    const reissue = reqEvent("zai-max-coolcap", CODING_URL, { model: "glm-5.3-flash", messages: [] }, "cap2-sess")
    const held = hooks.get("http.request").cb(reissue)
    await settleHookUnderMockedClock(t, held)
    await assert.rejects(
      held,
      (err) => {
        assert.match(err.message, /zai-multi-account:/)
        assert.match(err.message, /all keys cooling down/)
        assert.match(err.message, /next key usable at \d{4}-/)
        assert.match(err.message, /refusing to issue an unauthenticated request/)
        return true
      },
    )
    const elapsed = Date.now() - 1000000
    assert.ok(elapsed >= 25, `budget exhaustion must bind at the 25ms cap, saw ${elapsed}ms of mocked time`)
    assert.equal(reissue.request.headers.get("authorization"), null)
  })
})

// --- guarded hooks + observability ---

test("budget exhaustion reports each knob's own value in the error and in the hold_exhausted log line", async (t) => {
  writePool("zai-max-knobvals", [{ label: "x1", apiKey: "knobvals-key-alph" }])
  // Four distinct values, so a knob read in the wrong place cannot pass.
  await withEnv({ ZAI_ROTATE_COOLDOWN_MS: "60000", ZAI_QUOTA_WAIT_MAX_MS: "25", ZAI_MAX_RETRY_ATTEMPTS: "7", ZAI_QUOTA_POLL_MS: "11" }, async () => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000000 })
    const event = reqEvent("zai-max-knobvals", CODING_URL, { model: "glm-5.3-flash", messages: [] }, "knobvals-sess")
    await hooks.get("http.request").cb(event)
    await hooks.get("http.response").cb(resEvent(event, 429))

    const reissue = reqEvent("zai-max-knobvals", CODING_URL, { model: "glm-5.3-flash", messages: [] }, "knobvals-sess")
    const held = hooks.get("http.request").cb(reissue)
    await settleHookUnderMockedClock(t, held)
    const thrown = await rejectionOf(held)
    assertAttributedOnce(thrown.message, "thrown hold-exhausted error")
    assert.match(thrown.message, /held 25ms of the 25ms cap across 2 hold attempts \(max 7\); refusing/)
    const logged = readLog().filter((l) => l.event === "hold_exhausted" && l.providerID === "zai-max-knobvals").pop()
    assert.ok(logged, "the exhaustion must be logged")
    assert.equal(logged.capMs, 25)
    assert.equal(logged.maxAttempts, 7)
    assert.equal(logged.heldMs, 25)
    assert.equal(logged.holdAttempts, 2)
  })
})

test("the hold-attempt bound is ZAI_MAX_RETRY_ATTEMPTS: a bound below one attempt refuses before any hold", async () => {
  writePool("zai-max-attemptbound", [{ label: "a1", apiKey: "attempt-key-alpha-1" }])
  // 0.5 is a valid knob (finite, > 0) and is below the first hold attempt (1); the wait cap is small so
  // a wrongly-read bound would hold ~25ms and report two attempts instead of failing at once.
  await withEnv({ ZAI_ROTATE_COOLDOWN_MS: "60000", ZAI_QUOTA_WAIT_MAX_MS: "25", ZAI_MAX_RETRY_ATTEMPTS: "0.5" }, async () => {
    const event = reqEvent("zai-max-attemptbound", CODING_URL, { model: "glm-5.3-flash", messages: [] }, "attemptbound-sess")
    await hooks.get("http.request").cb(event)
    await hooks.get("http.response").cb(resEvent(event, 429))
    await assert.rejects(
      hooks.get("http.request").cb(reqEvent("zai-max-attemptbound", CODING_URL, { model: "glm-5.3-flash", messages: [] }, "attemptbound-sess")),
      (err) => /held 0ms of the 25ms cap across 1 hold attempts \(max 0\.5\)/.test(err.message),
    )
  })
})

test("the hold-attempt boundary is exclusive: a bound of 1 allows exactly one hold, then refuses on the second attempt", async (t) => {
  writePool("zai-max-attemptone", [{ label: "o1", apiKey: "attempt-key-beta-2" }])
  // Cooldown far outlasts the test and the wait cap is small, so the first attempt holds the 25ms cap and the
  // second attempt is refused. A >= bound would refuse at once with "held 0ms ... across 1 hold attempts".
  // The clock is mocked: the hold's 25ms sleep advances only via tick.
  await withEnv({ ZAI_ROTATE_COOLDOWN_MS: "600000", ZAI_QUOTA_WAIT_MAX_MS: "25", ZAI_MAX_RETRY_ATTEMPTS: "1" }, async () => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000000 })
    const event = reqEvent("zai-max-attemptone", CODING_URL, { model: "glm-5.3-flash", messages: [] }, "attemptone-sess")
    await hooks.get("http.request").cb(event)
    await hooks.get("http.response").cb(resEvent(event, 429))
    const reissue = reqEvent("zai-max-attemptone", CODING_URL, { model: "glm-5.3-flash", messages: [] }, "attemptone-sess")
    const held = hooks.get("http.request").cb(reissue)
    await settleHookUnderMockedClock(t, held)
    const thrown = await rejectionOf(held)
    assert.match(thrown.message, /held 25ms of the 25ms cap across 2 hold attempts \(max 1\); refusing/)
    const logged = readLog().filter((l) => l.event === "hold_exhausted" && l.providerID === "zai-max-attemptone").pop()
    assert.equal(logged.holdAttempts, 2)
    assert.equal(logged.maxAttempts, 1)
    assert.equal(logged.heldMs, 25)
  })
})

// A quota-style 429 on a /coding/ endpoint, then the retry hook. Returns the retry event and the logged decision.
async function quotaRetry(providerID, sessionID) {
  const event = reqEvent(providerID, CODING_URL, { model: "glm-5.3-flash", messages: [] }, sessionID)
  await hooks.get("http.request").cb(event)
  await hooks.get("http.response").cb(resEvent(event, 429, { "retry-after": "0.03" }))
  const retry = retryEvent(event, 429, 2)
  await hooks.get("retry").cb(retry)
  const decided = readLog().filter((l) => l.providerID === providerID && l.sessionID === sessionID && (l.event === "hold_resume" || l.event === "quota_429_no_hold")).pop()
  return { retry, decided }
}

test("ZAI_QUOTA_WAIT_DISABLED=1 turns the quota hold off (host default applies); unset keeps it on", async () => {
  writePool("zai-max-qwoff", [{ label: "q1", apiKey: "qwoff-key-alpha-01" }])
  await withEnv({ ZAI_QUOTA_WAIT_DISABLED: "1" }, async () => {
    const { retry, decided } = await quotaRetry("zai-max-qwoff", "qwoff-sess")
    assert.equal(retry.decision, undefined, "disabled: no hold decision, the host default retry policy applies")
    assert.equal(decided.event, "quota_429_no_hold")
    assert.equal(decided.reason, "quota-wait-disabled")
  })
  writePool("zai-max-qwon", [{ label: "q1", apiKey: "qwon-key-alpha-001" }])
  await withEnv({ ZAI_QUOTA_WAIT_DISABLED: null }, async () => {
    const { retry, decided } = await quotaRetry("zai-max-qwon", "qwon-sess")
    assert.deepEqual(retry.decision, { retry: true, delay: 30 }, "unset: the server-derived hold is the decision")
    assert.equal(decided.event, "hold_resume")
    assert.equal(decided.reason, "quota-hold")
  })
})

test("only the exact value 1 disables the quota hold: 0 and true keep it on", async () => {
  for (const value of ["0", "true"]) {
    const providerID = `zai-max-qwval${value}`
    writePool(providerID, [{ label: "q1", apiKey: "qwval-key-alpha-01" }])
    await withEnv({ ZAI_QUOTA_WAIT_DISABLED: value }, async () => {
      const { retry } = await quotaRetry(providerID, `qwval-${value}-sess`)
      assert.deepEqual(retry.decision, { retry: true, delay: 30 }, `ZAI_QUOTA_WAIT_DISABLED=${value} must not disable the hold`)
    })
  }
})

test("request resolution: a usable active key logs neither a rotation nor a hold; a cooled one logs exactly one rotation from/to", async () => {
  writePool("zai-max-resolvelog", [{ label: "a", apiKey: "resolve-key-alpha-1" }, { label: "b", apiKey: "resolve-key-beta-02" }])
  await withEnv({ ZAI_ROTATE_COOLDOWN_MS: "600000" }, async () => {
    const own = (events) => readLog().filter((l) => l.providerID === "zai-max-resolvelog" && events.includes(l.event))
    const first = reqEvent("zai-max-resolvelog")
    await hooks.get("http.request").cb(first)
    assert.equal(first.request.headers.get("authorization"), "Bearer resolve-key-alpha-1")
    assert.deepEqual(own(["key_rotated", "hold_resume"]), [], "the fast path logs no rotation and no hold resume")

    await hooks.get("http.response").cb(resEvent(first, 429))
    const second = reqEvent("zai-max-resolvelog")
    await hooks.get("http.request").cb(second)
    assert.equal(second.request.headers.get("authorization"), "Bearer resolve-key-beta-02")
    const rotated = own(["key_rotated"])
    assert.equal(rotated.length, 1)
    assert.equal(rotated[0].from, 0)
    assert.equal(rotated[0].to, 1)
    assert.equal(rotated[0].reason, "active-key-unusable")
    assert.deepEqual(own(["hold_resume"]), [], "a rotation to a usable key is not a hold")

    const third = reqEvent("zai-max-resolvelog")
    await hooks.get("http.request").cb(third)
    assert.equal(own(["key_rotated"]).length, 1, "the same active key again: no further rotation is logged")
  })
})

test("the key_cooldown log line reports the configured cooldown, not another knob", async () => {
  writePool("zai-max-cdlog", [{ label: "c1", apiKey: "cdlog-key-alpha-1" }])
  await withEnv({ ZAI_ROTATE_COOLDOWN_MS: "12345", ZAI_QUOTA_WAIT_MAX_MS: "99999", ZAI_QUOTA_POLL_MS: "77", ZAI_MAX_RETRY_ATTEMPTS: "9" }, async () => {
    const event = reqEvent("zai-max-cdlog")
    await hooks.get("http.request").cb(event)
    await hooks.get("http.response").cb(resEvent(event, 429))
    const logged = readLog().filter((l) => l.event === "key_cooldown" && l.providerID === "zai-max-cdlog").pop()
    assert.ok(logged, "the cooldown must be logged")
    assert.equal(logged.cooldownMs, 12345)
  })
})

test("malformed retry event: no throw, no decision (host default preserved)", async () => {
  const event = reqEvent("zai-max-brim")
  const retry = retryEvent(event, 429, 2)
  delete retry.error
  assert.doesNotThrow(() => hooks.get("retry").cb(retry), "guarded classification must never throw")
  assert.equal(retry.decision, undefined)
})

test("hostile response surface: logged as non-essential failure, flow proceeds", async () => {
  writePool("zai-max-hostile", [{ label: "z1", apiKey: "host-key-alpha-01" }])
  const event = reqEvent("zai-max-hostile")
  await hooks.get("http.request").cb(event)
  const hostile = resEvent(event, 429)
  hostile.response = { status: 429, headers: { get: () => { throw new Error("boom-sink") } } }
  assert.doesNotThrow(() => hooks.get("http.response").cb(hostile))
  const guard = readLog().find((l) => l.event === "hook_non_essential_failure" && l.hook === "http.response")
  assert.ok(guard, "the guard must log the failure")
  assert.match(guard.error, /boom-sink/)
  const next = reqEvent("zai-max-hostile")
  await hooks.get("http.request").cb(next)
  assert.equal(next.request.headers.get("authorization"), "Bearer host-key-alpha-01", "the auth path is unharmed")
})

test("correlation miss: an uncorrelated response logs loudly and does not crash", async () => {
  writePool("zai-max-miss", [{ label: "w1", apiKey: "miss-key-alpha-01" }])
  // A real request first (so the pool is loaded), then a response whose
  // request was never seen by http.request - the miss must be loud.
  const seen = reqEvent("zai-max-miss")
  await hooks.get("http.request").cb(seen)
  const stranger = reqEvent("zai-max-miss", CODING_URL, { model: "glm-5.3-flash", messages: [] }, "stranger-sess")
  assert.notEqual(stranger.request, seen.request)
  assert.doesNotThrow(() => hooks.get("http.response").cb(resEvent(stranger, 429)))
  const miss = readLog().find((l) => l.event === "correlation_miss" && l.providerID === "zai-max-miss" && l.sessionID === "stranger-sess")
  assert.ok(miss, "correlation_miss must be logged")
  assert.equal(miss.status, 429)
})

test("server errors log request_error with provider tag and status", async () => {
  writePool("zai-max-500", [{ label: "e1", apiKey: "err-key-alpha-001" }])
  const event = reqEvent("zai-max-500")
  await hooks.get("http.request").cb(event)
  await hooks.get("http.response").cb(resEvent(event, 500))
  const line = readLog().find((l) => l.event === "request_error" && l.providerID === "zai-max-500" && l.status === 500)
  assert.ok(line, "request_error must be logged for 5xx")
  assert.equal(line.keyPrefix, "****...-001", "the key prefix mask must be present (tail only)")
})

test("non-zai-max provider events are untouched: no auth injection, no retry decision", async () => {
  const foreign = reqEvent("openrouter", CODING_URL, { model: "glm-5.3", messages: [] })
  await hooks.get("http.request").cb(foreign)
  assert.equal(foreign.request.headers.get("authorization"), null, "foreign providers must not be touched")

  const foreignRetry = retryEvent(foreign, 429, 2)
  await hooks.get("retry").cb(foreignRetry)
  assert.equal(foreignRetry.decision, undefined)

  const foreignRes = resEvent(foreign, 429)
  assert.doesNotThrow(() => hooks.get("http.response").cb(foreignRes))
  assert.ok(!readLog().some((l) => l.providerID === "openrouter" && l.event === "key_cooldown"), "no classification for foreign providers")
})

test("a lookalike provider id without the dash after zai-max is not owned", async () => {
  writePool("zai-maxlookalike", [{ label: "x1", type: "plan", apiKey: "look-key-alpha-001" }])
  const event = reqEvent("zai-maxlookalike")
  await hooks.get("http.request").cb(event)
  assert.equal(event.request.headers.get("authorization"), null, "zai-maxlookalike does not start with zai-max-")
})

// --- logging hygiene ---

test("log lines mask keys to a short tail and never carry full key material or any leading characters", async () => {
  const secret = "supersecret-key-material-9999"
  writePool("zai-max-mask", [{ label: "k", apiKey: secret }])
  const event = reqEvent("zai-max-mask")
  await hooks.get("http.request").cb(event)
  await hooks.get("http.response").cb(resEvent(event, 401))

  const raw = readFileSync(LOG, "utf-8")
  assert.ok(!raw.includes(secret), "full key material must never reach the log")
  assert.ok(raw.includes("****...9999"), "the masked tail must be present")
  assert.ok(!raw.includes("supe"), "no leading characters of the key may reach the log")
  const disabled = readLog().find((l) => l.event === "key_disabled" && l.providerID === "zai-max-mask")
  assert.equal(disabled.keyPrefix, "****...9999")
})

// --- ZAI_API_KEY_MAX_CHARS retuned invalid at runtime: the request path fails loudly ---

test("ZAI_API_KEY_MAX_CHARS retuned invalid at runtime: the next request after the pool file changes fails with the ConfigError, logged as scope resolve", async () => {
  writePool("zai-max-retune-keymax", [{ label: "r1", type: "plan", apiKey: "retune-keymax-alpha-1" }])
  await withEnv({ ZAI_API_KEY_MAX_CHARS: "not-a-number" }, async () => {
    writePool("zai-max-retune-keymax", [{ label: "r1", type: "plan", apiKey: "retune-keymax-alpha-2" }]) // the mtime moves: the next read re-inspects
    const thrown = await rejectionOf(hooks.get("http.request").cb(reqEvent("zai-max-retune-keymax")))
    assert.ok(thrown instanceof ConfigError, `expected a ConfigError, got ${thrown?.constructor?.name}`)
    assert.match(thrown.message, /ZAI_API_KEY_MAX_CHARS/)
    const logged = readLog().filter((l) => l.event === "request_error" && l.providerID === "zai-max-retune-keymax" && l.scope === "resolve").pop()
    assert.equal(logged?.error, thrown.message)
  })
})

// --- runtime retune to an invalid numeric knob ---

test("runtime retune to an invalid knob fails the auth path loudly and is logged", async () => {
  writePool("zai-max-retune-auth", [{ label: "r1", type: "plan", apiKey: "retune-key-alpha-1" }])
  // A cooldown far longer than the test: the key is still cooling on the next request, and the invalid
  // knob is read before any hold starts, so nothing waits on it.
  await withEnv({ ZAI_ROTATE_COOLDOWN_MS: "600000" }, async () => {
    const first = reqEvent("zai-max-retune-auth")
    await hooks.get("http.request").cb(first)
    await hooks.get("http.response").cb(resEvent(first, 429)) // the only key now cools down

    await withEnv({ ZAI_QUOTA_WAIT_MAX_MS: "not-a-number" }, () =>
      assert.rejects(
        () => hooks.get("http.request").cb(reqEvent("zai-max-retune-auth")),
        (err) =>
          err instanceof ConfigError &&
          err.name === "ConfigError" &&
          /^zai-multi-account: /.test(err.message) &&
          err.message.includes("ZAI_QUOTA_WAIT_MAX_MS") &&
          err.message.includes('"not-a-number"'),
      ),
    )
    const logged = readLog().filter((l) => l.event === "request_error" && l.scope === "resolve" && l.providerID === "zai-max-retune-auth").pop()
    assert.ok(logged, "the auth-path failure must be logged")
    assert.match(logged.error, /ZAI_QUOTA_WAIT_MAX_MS/)
    assertAttributedOnce(logged.error, "logged ConfigError")
  })
})

test("runtime retune to an invalid knob inside the guarded retry hook is logged, never silent", async () => {
  writePool("zai-max-retune-retry", [{ label: "r1", type: "plan", apiKey: "retune-key-beta-02" }])
  const event = reqEvent("zai-max-retune-retry")
  await hooks.get("http.request").cb(event)
  await withEnv({ ZAI_QUOTA_WAIT_MAX_MS: "-1" }, async () => {
    const retry = retryEvent(event, 429, 2)
    await hooks.get("retry").cb(retry)
    assert.equal(retry.decision, undefined, "no decision is made on an invalid knob: the host default applies")
    const failure = readLog().filter((l) => l.event === "hook_non_essential_failure" && l.hook === "retry" && l.providerID === "zai-max-retune-retry").pop()
    assert.ok(failure, "the guarded hook failure must be logged")
    assert.match(failure.error, /ZAI_QUOTA_WAIT_MAX_MS/)
    assertAttributedOnce(failure.error, "logged guarded-hook ConfigError")
  })
})

// --- provider concurrency limits (the zai-limits.json contract) ---
// Each test writes its own limits document in the shared work dir and
// passes it via ZAI_LIMITS_FILE (withEnv restores it). Every test releases
// its limiter slots (fires the real http.response events) before ending so
// the shared limiter state stays clean for later tests.

// Writes a limits document with a deterministic mtime bump.
function writeLimitsDoc(name, doc, mtimeMs = Date.now() + 60000) {
  const path = join(work, name)
  writeFileSync(path, JSON.stringify(doc))
  utimesSync(path, new Date(mtimeMs), new Date(mtimeMs))
  return path
}

// Lets a held hook promise reach its wait point without sleeping: bounded
// setImmediate turns only, no timers.
async function settleTurns(turns = 5) {
  for (let i = 0; i < turns; i++) await new Promise((r) => setImmediate(r))
}

// Starts the http.request hook without awaiting it; returns { promise, settledFn }.
function startRequest(event) {
  let settled = false
  const promise = hooks.get("http.request").cb(event)
  promise.then(() => { settled = true }, () => { settled = true })
  return { promise, isSettled: () => settled }
}

test("limits: a second concurrent request for a capped provider holds until the first response releases it", async () => {
  writePool("zai-max-limcap", [{ label: "l1", type: "plan", apiKey: "limcap-key-alpha-1" }])
  const limitsPath = writeLimitsDoc("limits-limcap.json", { version: 1, providers: { "zai-max-limcap": { max_concurrent_requests: 1 } } })
  await withEnv({ ZAI_LIMITS_FILE: limitsPath }, async () => {
    const first = reqEvent("zai-max-limcap")
    await hooks.get("http.request").cb(first)
    assert.equal(first.request.headers.get("authorization"), "Bearer limcap-key-alpha-1")

    const second = reqEvent("zai-max-limcap", CODING_URL, { model: "glm-5.3-flash", messages: [] }, "limcap-s2")
    const held = startRequest(second)
    await settleTurns()
    assert.equal(held.isSettled(), false, "the held hook must not settle before the response event")
    assert.equal(second.request.headers.get("authorization"), "Bearer limcap-key-alpha-1", "auth happens before the hold")
    const holdLog = readLog().filter((l) => l.event === "limiter_hold" && l.providerID === "zai-max-limcap")
    assert.equal(holdLog.length, 1, "the hold must be logged")
    assert.equal(holdLog[0].cap, 1)
    assert.equal(holdLog[0].queueLength, 1)

    await hooks.get("http.response").cb(resEvent(first, 200))
    await held.promise
    assert.equal(held.isSettled(), true, "the first response releases the slot")
    assert.equal(second.request.headers.get("authorization"), "Bearer limcap-key-alpha-1")
    const resumes = readLog().filter((l) => l.event === "limiter_resume" && l.providerID === "zai-max-limcap")
    assert.ok(resumes.length >= 1, "the resume must be logged")

    // State hygiene: release the second request's slot with its real response.
    await hooks.get("http.response").cb(resEvent(second, 200))
  })
})

test("limits: the release fires on any response status - a 429 response unblocks the held request", async () => {
  writePool("zai-max-limstatus", [{ label: "s1", type: "plan", apiKey: "limstat-key-alpha-1" }])
  const limitsPath = writeLimitsDoc("limits-limstatus.json", { version: 1, providers: { "zai-max-limstatus": { max_concurrent_requests: 1 } } })
  await withEnv({ ZAI_LIMITS_FILE: limitsPath }, async () => {
    const first = reqEvent("zai-max-limstatus")
    await hooks.get("http.request").cb(first)
    const second = reqEvent("zai-max-limstatus", CODING_URL, { model: "glm-5.3-flash", messages: [] }, "limstatus-s2")
    const held = startRequest(second)
    await settleTurns()
    assert.equal(held.isSettled(), false)

    await hooks.get("http.response").cb(resEvent(first, 429))
    await held.promise
    assert.equal(held.isSettled(), true, "any response status releases the limiter slot")

    await hooks.get("http.response").cb(resEvent(second, 200)) // state hygiene
  })
})

test("limits: an uncorrelated stranger response releases nothing - the held request stays held", async () => {
  writePool("zai-max-limstranger", [{ label: "w1", type: "plan", apiKey: "limstr-key-alpha-1" }])
  const limitsPath = writeLimitsDoc("limits-limstranger.json", { version: 1, providers: { "zai-max-limstranger": { max_concurrent_requests: 1 } } })
  await withEnv({ ZAI_LIMITS_FILE: limitsPath }, async () => {
    const first = reqEvent("zai-max-limstranger")
    await hooks.get("http.request").cb(first)
    const second = reqEvent("zai-max-limstranger", CODING_URL, { model: "glm-5.3-flash", messages: [] }, "limstranger-s2")
    const held = startRequest(second)
    await settleTurns()
    assert.equal(held.isSettled(), false)

    // A response whose request was never seen by http.request must release
    // nothing (no ghost releases).
    const stranger = reqEvent("zai-max-limstranger", CODING_URL, { model: "glm-5.3-flash", messages: [] }, "limstranger-stranger")
    await hooks.get("http.response").cb(resEvent(stranger, 200))
    await settleTurns()
    assert.equal(held.isSettled(), false, "a stranger response must not release someone else's slot")

    await hooks.get("http.response").cb(resEvent(first, 200))
    await held.promise
    assert.equal(held.isSettled(), true, "only the real response releases")

    await hooks.get("http.response").cb(resEvent(second, 200)) // state hygiene
  })
})

test("limits: a held request past ZAI_QUOTA_WAIT_MAX_MS rejects with the attributed limiter error", async (t) => {
  writePool("zai-max-limbudget2", [{ label: "b1", type: "plan", apiKey: "limbud-key-alpha-1" }])
  const limitsPath = writeLimitsDoc("limits-limbudget2.json", { version: 1, providers: { "zai-max-limbudget2": { max_concurrent_requests: 1 } } })
  await withEnv({ ZAI_LIMITS_FILE: limitsPath, ZAI_QUOTA_WAIT_MAX_MS: "5" }, async () => {
    // The limiter deadline is an unref'd timer by contract (it must never
    // hold the process open), so the test drives it on the mocked clock
    // instead of relying on it to keep the event loop alive.
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000000 })
    const first = reqEvent("zai-max-limbudget2")
    await hooks.get("http.request").cb(first)
    const second = reqEvent("zai-max-limbudget2", CODING_URL, { model: "glm-5.3-flash", messages: [] }, "limbudget2-s2")
    const rejected = hooks.get("http.request").cb(second)
    await settleTurns()
    const holdLog = readLog().filter((l) => l.event === "limiter_hold" && l.providerID === "zai-max-limbudget2")
    assert.equal(holdLog.length, 1, "the second request must be held, not rejected at once")
    assert.equal(holdLog[0].budgetMs, 5)
    t.mock.timers.tick(5) // the budget expires on the mocked clock
    const thrown = await rejectionOf(rejected)
    assertAttributedOnce(thrown.message, "thrown limiter-exhausted error")
    assert.match(thrown.message, /is at its concurrency cap/)
    assert.match(thrown.message, /refusing to bypass the provider cap/)
    const exhausted = readLog().filter((l) => l.event === "limiter_exhausted" && l.providerID === "zai-max-limbudget2").pop()
    assert.ok(exhausted, "limiter_exhausted must be logged")
    assert.equal(exhausted.cap, 1)
    assert.equal(exhausted.budgetMs, 5)
    assert.ok(exhausted.waited >= 5, "the waiter must have waited out the budget")
    const errLog = readLog().filter((l) => l.event === "request_error" && l.providerID === "zai-max-limbudget2" && l.scope === "limits").pop()
    assert.ok(errLog, "the thrown limiter error must be logged with scope limits")
    assert.equal(errLog.error, thrown.message)

    // State hygiene: the first request still holds its slot - release it.
    await hooks.get("http.response").cb(resEvent(first, 200))
  })
})

test("limits: a missing limits document leaves requests uncapped - concurrent requests proceed", async () => {
  writePool("zai-max-limmissing", [{ label: "m1", type: "plan", apiKey: "limmiss-key-alpha-1" }])
  const absent = join(work, "limits-limmissing-absent.json") // never written
  await withEnv({ ZAI_LIMITS_FILE: absent }, async () => {
    const one = reqEvent("zai-max-limmissing")
    const two = reqEvent("zai-max-limmissing", CODING_URL, { model: "glm-5.3-flash", messages: [] }, "limmissing-s2")
    await hooks.get("http.request").cb(one)
    await hooks.get("http.request").cb(two)
    assert.equal(one.request.headers.get("authorization"), "Bearer limmiss-key-alpha-1")
    assert.equal(two.request.headers.get("authorization"), "Bearer limmiss-key-alpha-1")
    const missing = readLog().filter((l) => l.event === "limits_missing" && l.path === absent)
    assert.ok(missing.length >= 1, "the missing state must be loud")

    await hooks.get("http.response").cb(resEvent(one, 200)) // state hygiene
    await hooks.get("http.response").cb(resEvent(two, 200))
  })
})

test("limits: a present-but-invalid document fails the request fast with a ConfigError naming the path", async () => {
  writePool("zai-max-liminvalid", [{ label: "i1", type: "plan", apiKey: "liminv-key-alpha-1" }])
  const limitsPath = writeLimitsDoc("limits-liminvalid.json", { version: 2, providers: {} })
  await withEnv({ ZAI_LIMITS_FILE: limitsPath }, async () => {
    const event = reqEvent("zai-max-liminvalid")
    const thrown = await rejectionOf(hooks.get("http.request").cb(event))
    assert.ok(thrown instanceof ConfigError, `must be a ConfigError, got: ${thrown?.constructor?.name}`)
    assert.ok(thrown.message.includes(limitsPath), thrown.message)
    assert.ok(thrown.message.includes("the zai limits document must carry version 1"), thrown.message)
    const errLog = readLog().filter((l) => l.event === "request_error" && l.providerID === "zai-max-liminvalid" && l.scope === "limits").pop()
    assert.ok(errLog, "the refusal must be logged with scope limits")
    assert.equal(errLog.error, thrown.message)
  })
})

test("limits: a valid document without an entry for the provider leaves it uncapped", async () => {
  writePool("zai-max-limunlisted", [{ label: "u1", type: "plan", apiKey: "limunl-key-alpha-1" }])
  const limitsPath = writeLimitsDoc("limits-limunlisted.json", { version: 1, providers: { "zai-max-limotherprovider": { max_concurrent_requests: 1 } } })
  await withEnv({ ZAI_LIMITS_FILE: limitsPath }, async () => {
    const one = reqEvent("zai-max-limunlisted")
    const two = reqEvent("zai-max-limunlisted", CODING_URL, { model: "glm-5.3-flash", messages: [] }, "limunlisted-s2")
    await hooks.get("http.request").cb(one)
    await hooks.get("http.request").cb(two)
    assert.equal(one.request.headers.get("authorization"), "Bearer limunl-key-alpha-1")
    assert.equal(two.request.headers.get("authorization"), "Bearer limunl-key-alpha-1")

    await hooks.get("http.response").cb(resEvent(one, 200)) // state hygiene
    await hooks.get("http.response").cb(resEvent(two, 200))
  })
})

test("limits: a replayed response event releases nothing - the cap is not softened", async () => {
  writePool("zai-max-limreplay", [{ label: "r1", type: "plan", apiKey: "limrep-key-alpha-1" }])
  const limitsPath = writeLimitsDoc("limits-limreplay.json", { version: 1, providers: { "zai-max-limreplay": { max_concurrent_requests: 1 } } })
  await withEnv({ ZAI_LIMITS_FILE: limitsPath }, async () => {
    const first = reqEvent("zai-max-limreplay")
    await hooks.get("http.request").cb(first)
    const second = reqEvent("zai-max-limreplay", CODING_URL, { model: "glm-5.3-flash", messages: [] }, "limreplay-s2")
    const held = startRequest(second)
    await settleTurns()
    assert.equal(held.isSettled(), false, "precondition: the second request is held at the cap")

    const firstResponse = resEvent(first, 200)
    await hooks.get("http.response").cb(firstResponse) // the real response: handover admits the second
    await held.promise
    assert.equal(held.isSettled(), true, "the real response admits the held request")

    // A REPLAY of the same response event for the same request object must
    // release nothing.
    const resumesBefore = readLog().filter((l) => l.event === "limiter_resume" && l.providerID === "zai-max-limreplay").length
    await hooks.get("http.response").cb(firstResponse)
    await settleTurns()
    const resumesAfter = readLog().filter((l) => l.event === "limiter_resume" && l.providerID === "zai-max-limreplay").length
    assert.equal(resumesAfter, resumesBefore, "a replayed response must release nothing")

    // The cap is not softened: the third request is still HELD.
    const third = reqEvent("zai-max-limreplay", CODING_URL, { model: "glm-5.3-flash", messages: [] }, "limreplay-s3")
    const held3 = startRequest(third)
    await settleTurns()
    assert.equal(held3.isSettled(), false, "the replay must not have softened the cap: the third request stays held")

    // State hygiene: the second request's real response hands the third in,
    // then the third's response drains the slot.
    await hooks.get("http.response").cb(resEvent(second, 200))
    await held3.promise
    assert.equal(held3.isSettled(), true)
    await hooks.get("http.response").cb(resEvent(third, 200))
  })
})

test("limits: a response under an invalid limits document never throws and resumes nothing; the slot is still freed", async () => {
  writePool("zai-max-limrelinv", [{ label: "ri1", type: "plan", apiKey: "limrelinv-key-alpha-1" }])
  const T = Date.now() + 900000
  const limitsPath = writeLimitsDoc("limits-limrelinv.json", { version: 1, providers: { "zai-max-limrelinv": { max_concurrent_requests: 1 } } }, T)
  await withEnv({ ZAI_LIMITS_FILE: limitsPath }, async () => {
    const first = reqEvent("zai-max-limrelinv")
    await hooks.get("http.request").cb(first)
    const second = reqEvent("zai-max-limrelinv", CODING_URL, { model: "glm-5.3-flash", messages: [] }, "limrelinv-s2")
    const held = startRequest(second)
    await settleTurns()
    assert.equal(held.isSettled(), false, "precondition: the second request is held at the cap")

    writeLimitsDoc("limits-limrelinv.json", { version: 2, providers: {} }, T + 1000) // the invalid document
    const resumesBefore = readLog().filter((l) => l.event === "limiter_resume" && l.providerID === "zai-max-limrelinv").length
    await hooks.get("http.response").cb(resEvent(first, 200)) // must not throw
    await settleTurns()
    assert.equal(held.isSettled(), false, "no admission on an unknown cap: the held request stays held")
    const resumesAfter = readLog().filter((l) => l.event === "limiter_resume" && l.providerID === "zai-max-limrelinv").length
    assert.equal(resumesAfter, resumesBefore, "no limiter_resume under an unreadable cap")
    const unreadable = readLog().filter((l) => l.event === "limiter_release_cap_unreadable" && l.providerID === "zai-max-limrelinv")
    assert.equal(unreadable.length, 1, "the unreadable cap is logged on the release")

    // The document is restored: the next acquire admits the held request
    // (the slot was freed), and the third queues behind nobody but the cap.
    writeLimitsDoc("limits-limrelinv.json", { version: 1, providers: { "zai-max-limrelinv": { max_concurrent_requests: 1 } } }, T + 2000)
    const third = reqEvent("zai-max-limrelinv", CODING_URL, { model: "glm-5.3-flash", messages: [] }, "limrelinv-s3")
    const held3 = startRequest(third)
    await settleTurns()
    assert.equal(held.isSettled(), true, "the held request is admitted first once the document is valid again")
    assert.equal(held3.isSettled(), false, "the third request queues behind the admitted one at cap 1")

    await hooks.get("http.response").cb(resEvent(second, 200)) // state hygiene
    await held3.promise
    await hooks.get("http.response").cb(resEvent(third, 200))
  })
})

test("limits: a request admitted while the document was missing releases nothing - a restored cap still binds", async () => {
  writePool("zai-max-limrestore", [{ label: "rs1", type: "plan", apiKey: "limrestore-key-alpha-1" }])
  const T = Date.now() + 960000
  const doc = { version: 1, providers: { "zai-max-limrestore": { max_concurrent_requests: 2 } } }
  const limitsPath = writeLimitsDoc("limits-limrestore.json", doc, T)
  await withEnv({ ZAI_LIMITS_FILE: limitsPath }, async () => {
    const a = reqEvent("zai-max-limrestore", CODING_URL, { model: "glm-5.3-flash", messages: [] }, "limrestore-a")
    const b = reqEvent("zai-max-limrestore", CODING_URL, { model: "glm-5.3-flash", messages: [] }, "limrestore-b")
    await hooks.get("http.request").cb(a)
    await hooks.get("http.request").cb(b) // cap 2: A and B in flight

    rmSync(limitsPath) // the document goes missing: uncapped
    const c = reqEvent("zai-max-limrestore", CODING_URL, { model: "glm-5.3-flash", messages: [] }, "limrestore-c")
    await hooks.get("http.request").cb(c) // admitted uncapped: takes no slot
    writeLimitsDoc("limits-limrestore.json", doc, T + 1000) // restored
    await hooks.get("http.response").cb(resEvent(c, 200)) // C never took a slot: releases nothing

    const d = reqEvent("zai-max-limrestore", CODING_URL, { model: "glm-5.3-flash", messages: [] }, "limrestore-d")
    const held = startRequest(d)
    await settleTurns()
    assert.equal(held.isSettled(), false, "A and B are still in flight at cap 2: D must stay held")

    await hooks.get("http.response").cb(resEvent(a, 200)) // hands the slot to D
    await held.promise
    assert.equal(held.isSettled(), true)
    await hooks.get("http.response").cb(resEvent(b, 200)) // state hygiene
    await hooks.get("http.response").cb(resEvent(d, 200))
  })
})

test("limits: a second setup() against an invalid document fails typed (the load refuses to start)", async () => {
  const { ctx: ctx2 } = makeCtx()
  const doc = join(work, "limits-setup-invalid.json")
  writeFileSync(doc, JSON.stringify({ version: 2, providers: {} }))
  utimesSync(doc, new Date(), new Date(Date.now() + 60000))
  await withEnv({ ZAI_LIMITS_FILE: doc }, async () => {
    const thrown = await rejectionOf(mod.default.setup(ctx2))
    assert.ok(thrown instanceof ConfigError, `must be a ConfigError, got: ${thrown?.constructor?.name}`)
    assert.ok(thrown.message.includes(doc), thrown.message)
    assert.ok(thrown.message.includes("the zai limits document must carry version 1"), thrown.message)
    assertAttributedOnce(thrown.message, "the setup refusal")
  })
})

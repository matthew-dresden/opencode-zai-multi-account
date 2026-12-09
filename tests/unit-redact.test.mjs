// Unit tests for src/redact.js: the secret registry, scrub(), and the deep
// log-copy redactValue(). Fixture secrets are FABRICATED at runtime from
// non-secret-shaped parts; nothing here resembles a real credential.
//
// The module is imported lazily per test so a missing or broken module fails
// each test individually.
import { test } from "node:test"
import assert from "node:assert/strict"

const load = () => import("../src/redact.js")

// A unique fabricated secret per call: head and tail tokens are distinctive,
// the interior carries the requested separator.
let counter = 0
function fabricate(separator = "") {
  counter += 1
  const n = String(counter)
  return [`head${n}qzvx`, `midseg${n}alpha`, `tail${n}zyxw`].join(separator)
}

test("scrub replaces a registered secret everywhere it appears with [REDACTED]", async () => {
  const { registerSecret, scrub } = await load()
  const secret = fabricate()
  registerSecret(secret)
  assert.equal(scrub(`before ${secret} middle ${secret} after`), "before [REDACTED] middle [REDACTED] after")
})

test("scrub leaves text without a registered secret untouched", async () => {
  const { scrub } = await load()
  assert.equal(scrub("plain text with no credential"), "plain text with no credential")
})

test("registerSecret ignores non-strings and the empty string, and never throws", async () => {
  const { registerSecret, scrub } = await load()
  for (const junk of [undefined, null, 0, 42, true, {}, [], Symbol("s"), ""]) {
    assert.doesNotThrow(() => registerSecret(junk), `registerSecret(${String(junk)})`)
  }
  assert.equal(scrub("text stays whole"), "text stays whole", "an empty registration must not scrub every character gap")
})

test("a registered secret is also scrubbed in its JSON-escaped form (a key whose segments are all shorter than the floor, so only the escaped form can match)", async () => {
  const { registerSecret, scrub, MIN_SECRET_CHARS } = await load()
  const secret = ["ab", "cd", "ef"].join("\n")
  assert.ok(secret.length >= MIN_SECRET_CHARS, "precondition: the whole value is registrable")
  assert.ok(secret.split("\n").every((segment) => segment.length < MIN_SECRET_CHARS), "precondition: no segment is registrable")
  registerSecret(secret)
  const escaped = JSON.stringify(secret).slice(1, -1)
  assert.ok(escaped.includes("\\n") && escaped !== secret, "precondition: the escaped form differs from the raw form")
  const out = scrub(`logged as ${escaped} here`)
  assert.equal(out, "logged as [REDACTED] here")
})

test("every whitespace or control-character separated segment of length >= 8 is scrubbed on its own", async () => {
  const { registerSecret, scrub } = await load()
  for (const separator of ["\n", "\r", "\0", "\t", " ", "\u001b"]) {
    const secret = fabricate(separator)
    registerSecret(secret)
    const segments = secret.split(/[\s\u0000-\u001f\u007f]+/)
    assert.equal(segments.length, 3, `precondition for separator ${JSON.stringify(separator)}`)
    for (const segment of segments) {
      assert.ok(segment.length >= 8, "fixture segments are long enough")
      const out = scrub(`only the piece ${segment} survives`)
      assert.ok(!out.includes(segment), `segment ${segment} (separator ${JSON.stringify(separator)}) leaked: ${out}`)
    }
  }
})

test("a segment shorter than 8 characters is not registered on its own (it would garble ordinary text)", async () => {
  const { registerSecret, scrub } = await load()
  const short = "ab1234" // 6 characters
  const secret = ["longsegmentnumberone", short].join("\n")
  registerSecret(secret)
  assert.equal(scrub(`keep ${short} here`), `keep ${short} here`)
})

test("scrub applies the longest registered value first so a short value never splits a longer one", async () => {
  const { registerSecret, scrub } = await load()
  const long = fabricate()
  const inner = long.slice(2, 12) // 10 chars, a substring of the long secret
  registerSecret(inner)
  registerSecret(long)
  assert.equal(scrub(`x ${long} y`), "x [REDACTED] y")
})

test("scrub redacts any Bearer credential even when never registered", async () => {
  const { scrub } = await load()
  assert.equal(scrub("header was Bearer unregisteredcredential123 ok"), "header was Bearer [REDACTED] ok")
  assert.equal(scrub("Bearer   spaced-out-credential"), "Bearer [REDACTED]")
  assert.equal(scrub("two Bearer aaaa and Bearer bbbb"), "two Bearer [REDACTED] and Bearer [REDACTED]")
})

test("the Bearer backstop is case-insensitive: an unregistered lower- or mixed-case bearer credential is scrubbed", async () => {
  const { scrub } = await load()
  assert.equal(scrub("sent bearer unregisteredcredential123 ok"), "sent Bearer [REDACTED] ok")
  assert.equal(scrub("BEARER   UPPERCASECREDENTIAL"), "Bearer [REDACTED]")
  assert.equal(scrub("a BeArEr mixedcasecredential z"), "a Bearer [REDACTED] z")
})

test("scrub is idempotent", async () => {
  const { registerSecret, scrub } = await load()
  const secret = fabricate()
  registerSecret(secret)
  const once = scrub(`Bearer ${secret} and ${secret}`)
  assert.equal(scrub(once), once)
})

test("scrub coerces non-strings safely and never throws", async () => {
  const { scrub } = await load()
  assert.equal(scrub(undefined), "undefined")
  assert.equal(scrub(null), "null")
  assert.equal(scrub(42), "42")
  assert.equal(typeof scrub({}), "string")
  const hostile = { toString() { throw new Error("no string for you") } }
  assert.doesNotThrow(() => scrub(hostile))
  assert.equal(typeof scrub(hostile), "string")
  assert.doesNotThrow(() => scrub(Symbol("sym")))
  assert.doesNotThrow(() => scrub(Object.create(null)))
})

test("redactValue scrubs strings, including strings nested in objects and arrays", async () => {
  const { registerSecret, redactValue } = await load()
  const secret = fabricate()
  registerSecret(secret)
  const out = redactValue({ a: secret, nested: { b: [secret, `x ${secret}`, 1, null, true] }, n: 7 })
  assert.deepEqual(out, { a: "[REDACTED]", nested: { b: ["[REDACTED]", "x [REDACTED]", 1, null, true] }, n: 7 })
})

test("redactValue scrubs object KEYS", async () => {
  const { registerSecret, redactValue } = await load()
  const secret = fabricate()
  registerSecret(secret)
  const out = redactValue({ [secret]: "value", ok: 1 })
  assert.deepEqual(Object.keys(out).sort(), ["[REDACTED]", "ok"])
})

test("redactValue does not mutate its input", async () => {
  const { registerSecret, redactValue } = await load()
  const secret = fabricate()
  registerSecret(secret)
  const input = { a: secret, list: [secret] }
  redactValue(input)
  assert.equal(input.a, secret)
  assert.equal(input.list[0], secret)
})

test("redactValue serializes an Error to a plain object with scrubbed message and stack", async () => {
  const { registerSecret, redactValue } = await load()
  const secret = fabricate()
  registerSecret(secret)
  const err = new TypeError(`boom ${secret}`)
  err.code = "E_FAB"
  const out = redactValue(err)
  assert.equal(Object.getPrototypeOf(out), Object.prototype, "a plain object, not an Error")
  assert.equal(out.name, "TypeError")
  assert.equal(out.code, "E_FAB")
  assert.equal(out.message, "boom [REDACTED]")
  assert.ok(typeof out.stack === "string" && out.stack.includes("TypeError"), "the stack is kept")
  assert.ok(!out.stack.includes(secret), "the stack is scrubbed")
  assert.ok(!JSON.stringify(out).includes(secret))
})

test("redactValue recurses a deep cause chain, however the key is nested", async () => {
  const { registerSecret, redactValue } = await load()
  const secret = fabricate()
  registerSecret(secret)
  const bottom = new Error(`bottom ${secret}`)
  const middle = new Error("middle", { cause: bottom })
  const top = new Error("top", { cause: middle })
  const out = redactValue(top)
  assert.equal(out.cause.cause.message, "bottom [REDACTED]")
  assert.ok(!JSON.stringify(out).includes(secret))
})

test("redactValue covers AggregateError.errors and a non-Error cause", async () => {
  const { registerSecret, redactValue } = await load()
  const secret = fabricate()
  registerSecret(secret)
  const aggregate = new AggregateError([new Error(`inner ${secret}`), `thrown ${secret}`], `agg ${secret}`, { cause: `c ${secret}` })
  const out = redactValue(aggregate)
  const text = JSON.stringify(out)
  assert.ok(!text.includes(secret), text)
  assert.equal(out.errors.length, 2)
  assert.equal(out.errors[0].message, "inner [REDACTED]")
  assert.equal(out.errors[1], "thrown [REDACTED]")
  assert.equal(out.cause, "c [REDACTED]")
})

test("redactValue is cycle-safe", async () => {
  const { registerSecret, redactValue } = await load()
  const secret = fabricate()
  registerSecret(secret)
  const loop = { name: secret }
  loop.self = loop
  loop.list = [loop]
  const err = new Error(`loop ${secret}`)
  err.cause = err
  assert.doesNotThrow(() => JSON.stringify(redactValue(loop)))
  assert.doesNotThrow(() => JSON.stringify(redactValue(err)))
  assert.ok(!JSON.stringify(redactValue(loop)).includes(secret))
  assert.ok(!JSON.stringify(redactValue(err)).includes(secret))
})

test("redactValue is depth-bounded: a very deep structure terminates and leaks nothing", async () => {
  const { registerSecret, redactValue } = await load()
  const secret = fabricate()
  registerSecret(secret)
  let deep = { leaf: secret }
  for (let i = 0; i < 500; i += 1) deep = { next: deep }
  let chain = new Error(`deep ${secret}`)
  for (let i = 0; i < 500; i += 1) chain = new Error(`link ${i}`, { cause: chain })
  const deepOut = JSON.stringify(redactValue(deep))
  const chainOut = JSON.stringify(redactValue(chain))
  assert.ok(!deepOut.includes(secret) && !chainOut.includes(secret))
  assert.ok(deepOut.includes("[max-depth]"), "the bound is visible as a placeholder, not a silent truncation")
  assert.ok(chainOut.includes("[max-depth]"), "the bound is visible in an Error cause chain too")
})

test("redactValue replaces Buffers and typed arrays with a fixed placeholder", async () => {
  const { registerSecret, redactValue } = await load()
  const secret = fabricate()
  registerSecret(secret)
  const buf = Buffer.from(secret)
  const typed = new Uint8Array(Buffer.from(secret))
  const out = redactValue({ buf, typed, ab: typed.buffer })
  assert.equal(out.buf, out.typed, "the same fixed placeholder for every binary value")
  assert.equal(typeof out.buf, "string")
  assert.ok(!JSON.stringify(out).includes(secret))
  assert.ok(!JSON.stringify(out).includes(Buffer.from(secret).toString("base64")))
})

test("redactValue never throws for ordinary or awkward values", async () => {
  const { redactValue } = await load()
  const throwingGetter = {}
  Object.defineProperty(throwingGetter, "boom", { enumerable: true, get() { throw new Error("getter") } })
  const values = [undefined, null, 0, 1.5, true, "s", 10n, Symbol("s"), () => 1, new Date(0), new Map([["k", "v"]]), new Set(["a"]), /re/, throwingGetter, Object.create(null), [undefined, () => 2]]
  for (const value of values) {
    assert.doesNotThrow(() => redactValue(value), `redactValue(${String(typeof value)})`)
    assert.doesNotThrow(() => JSON.stringify(redactValue(value)), `the copy is JSON-serializable: ${String(typeof value)}`)
  }
  assert.equal(redactValue(7), 7)
  assert.equal(redactValue(null), null)
  assert.equal(redactValue(true), true)
})

test("redactValue scrubs an Error-valued field inside a plain log object", async () => {
  const { registerSecret, redactValue } = await load()
  const secret = fabricate()
  registerSecret(secret)
  const out = redactValue({ event: "x", error: new Error(`bad ${secret}`) })
  assert.equal(out.error.message, "bad [REDACTED]")
})

test("the REAL Node Headers.set error for a malformed key is fully scrubbed (interior newline, NUL, CR)", async () => {
  const { registerSecret, scrub, redactValue } = await load()
  for (const separator of ["\n", "\0", "\r"]) {
    const secret = fabricate(separator)
    registerSecret(secret)
    let thrown
    try {
      new Headers().set("authorization", `Bearer ${secret}`)
    } catch (err) {
      thrown = err
    }
    assert.ok(thrown instanceof TypeError, `precondition: Node rejects a key with ${JSON.stringify(separator)}`)
    assert.ok(thrown.message.includes(secret), "precondition: Node echoes the whole key into the message")
    assert.ok(!scrub(thrown.message).includes(secret))
    for (const segment of secret.split(/[\s\u0000-\u001f]+/)) assert.ok(!scrub(thrown.message).includes(segment), segment)
    const serialized = JSON.stringify(redactValue(thrown))
    for (const segment of secret.split(/[\s\u0000-\u001f]+/)) assert.ok(!serialized.includes(segment), segment)
  }
})

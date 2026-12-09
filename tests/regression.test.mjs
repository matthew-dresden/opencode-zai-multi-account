// Regression suite: the v2 plugin export shape, hook registration surface,
// setup announce/cleanup lifecycle, lazy env tunables, the fail-fast message
// contract, and key masking. Ported scenarios from the v1 suites that still
// apply under the multi-provider v2 architecture (the v1 auth-loader shape
// tests are obsolete: v2 has no auth export and no getAuth() fallback).
import { test, after } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync, readFileSync, rmSync, utimesSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { withEnv } from "./helpers/env.mjs"
import { ATTRIBUTION_PREFIX, assertAttributedOnce } from "./helpers/attribution.mjs"

const work = mkdtempSync(join(tmpdir(), "zma-regression-test-"))
const LOG = join(work, "regression.log")

process.env.ZAI_ACCOUNTS_DIR = work
process.env.ZAI_MULTI_ACCOUNT_LOG = LOG

const mod = await import("../index.js")
const { pathOf, disposeWatchers } = await import("../src/pool.js")
const config = await import("../src/config.js")
const { maskKey, pluginError, errText, isSubscriptionEndpoint, requestUrl } = await import("../src/log.js")

function makeCtx() {
  const hooks = new Map()
  const opts = []
  return {
    ctx: {
      session: {
        hook: async (name, cb, o) => {
          hooks.set(name, cb)
          opts.push({ name, opts: o })
          return { dispose: async () => hooks.delete(name) }
        },
      },
    },
    hooks,
    opts,
  }
}

function writePool(providerID, accounts) {
  const path = pathOf(providerID)
  writeFileSync(path, JSON.stringify({ accounts }))
  utimesSync(path, new Date(), new Date(Date.now() + 60000))
}

function readLog() {
  try {
    return readFileSync(LOG, "utf-8").trim().split("\n").filter((l) => l.length > 0).map((l) => JSON.parse(l))
  } catch {
    return []
  }
}

after(() => {
  disposeWatchers()
  rmSync(work, { recursive: true, force: true })
})

// --- v2 export shape (replaces the v1 dual-shape/compat tests) ---

test("default export is the v2 plugin: { id, setup } and nothing else", () => {
  assert.equal(mod.default.id, "zai-multi-account")
  assert.equal(typeof mod.default.setup, "function")
  assert.equal(mod.default.server, undefined, "the v1 server() compat shape must be gone")
  assert.equal(mod.default.auth, undefined, "v2 has no auth export: hooks own auth")
  assert.equal(mod.ZaiMultiAccount, undefined, "the v1 entrypoint must be gone")
  assert.equal(Object.keys(mod.default).length, 2, "exactly id and setup are exported")
})

test("the package stays dependency-free: no runtime dependencies declared", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf-8"))
  assert.deepEqual(pkg.dependencies, undefined)
  assert.deepEqual(pkg.peerDependencies, undefined)
})

// --- hook registration surface ---

test("setup registers http.request, http.response, and retry, all unscoped, and returns a cleanup", async () => {
  const { ctx, opts } = makeCtx()
  const cleanup = await mod.default.setup(ctx)
  assert.equal(typeof cleanup, "function")
  assert.deepEqual(opts.map((o) => o.name).sort(), ["http.request", "http.response", "retry"])
  for (const o of opts) {
    assert.equal(o.opts, undefined, "hooks are registered unscoped: the provider prefix filter lives in the callbacks")
  }
  assert.doesNotThrow(() => cleanup())
  assert.doesNotThrow(() => cleanup(), "cleanup must be idempotent")
})

test("setup announces every provisioned pool once with provider, poolSize, path", async () => {
  writePool("zai-max-reg-brim", [{ label: "b", type: "plan", apiKey: "regB-key-alpha-1" }])
  writePool("zai-max-reg-acc", [{ label: "a", type: "plan", apiKey: "regA-key-alpha-1" }, { label: "a2", apiKey: "regA-key-beta-02" }])
  const { ctx } = makeCtx()
  await mod.default.setup(ctx)
  const announces = readLog().filter((l) => l.event === "plugin_loaded" && (l.providerID === "zai-max-reg-brim" || l.providerID === "zai-max-reg-acc"))
  assert.equal(announces.length, 2, `each pool announces once, saw: ${JSON.stringify(readLog().map((l) => l.event))}`)
  const brim = announces.find((l) => l.providerID === "zai-max-reg-brim")
  assert.equal(brim.poolSize, 1)
  assert.equal(brim.path, pathOf("zai-max-reg-brim"))
  const acc = announces.find((l) => l.providerID === "zai-max-reg-acc")
  assert.equal(acc.poolSize, 2)
})

// --- lazy env tunables ---

test("tunables are read lazily from env at use time", async () => {
  // Every touched variable starts unset; withEnv restores the prior values
  // (ZAI_MULTI_ACCOUNT_LOG included) afterwards.
  await withEnv(
    {
      ZAI_QUOTA_WAIT_DISABLED: null,
      ZAI_QUOTA_POLL_MS: null,
      ZAI_QUOTA_WAIT_MAX_MS: null,
      ZAI_MAX_RETRY_ATTEMPTS: null,
      ZAI_ROTATE_COOLDOWN_MS: null,
      ZAI_MULTI_ACCOUNT_LOG: null,
    },
    () => {
      process.env.ZAI_QUOTA_WAIT_DISABLED = "1"
      assert.equal(config.quotaWaitEnabled(), false)
      delete process.env.ZAI_QUOTA_WAIT_DISABLED
      assert.equal(config.quotaWaitEnabled(), true)

      process.env.ZAI_QUOTA_POLL_MS = "777"
      assert.equal(config.quotaPollMs(), 777)
      delete process.env.ZAI_QUOTA_POLL_MS
      assert.equal(config.quotaPollMs(), 300000)

      process.env.ZAI_QUOTA_WAIT_MAX_MS = "12345"
      assert.equal(config.quotaWaitMaxMs(), 12345)
      delete process.env.ZAI_QUOTA_WAIT_MAX_MS
      assert.equal(config.quotaWaitMaxMs(), 21600000)

      process.env.ZAI_MAX_RETRY_ATTEMPTS = "3"
      assert.equal(config.maxRetryAttempts(), 3)
      delete process.env.ZAI_MAX_RETRY_ATTEMPTS
      assert.equal(config.maxRetryAttempts(), 24)

      process.env.ZAI_ROTATE_COOLDOWN_MS = "987"
      assert.equal(config.cooldownMs(), 987)
      delete process.env.ZAI_ROTATE_COOLDOWN_MS
      assert.equal(config.cooldownMs(), 60000)

      process.env.ZAI_MULTI_ACCOUNT_LOG = join(work, "redirected.log")
      assert.equal(config.logPath(), join(work, "redirected.log"))
      delete process.env.ZAI_MULTI_ACCOUNT_LOG
      assert.equal(config.logPath(), null)
    },
  )
})

test("the lazy-tunables test restores pre-existing env: the suite log sink is still configured", () => {
  assert.equal(config.logPath(), LOG)
})

// --- numeric env validation (fail fast, no silent defaults) ---

// The estate's two non-default knobs: plain numbers, both valid.
const FLEET_QUOTA_WAIT_MAX_MS = "691200000"
const FLEET_MAX_RETRY_ATTEMPTS = "2400"

const NUMERIC_KNOBS = [
  { variable: "ZAI_QUOTA_WAIT_MAX_MS", getter: "quotaWaitMaxMs", dflt: 21600000 },
  { variable: "ZAI_QUOTA_POLL_MS", getter: "quotaPollMs", dflt: 300000 },
  { variable: "ZAI_MAX_RETRY_ATTEMPTS", getter: "maxRetryAttempts", dflt: 24 },
  { variable: "ZAI_ROTATE_COOLDOWN_MS", getter: "cooldownMs", dflt: 60000 },
  { variable: "ZAI_API_KEY_MAX_CHARS", getter: "apiKeyMaxChars", dflt: config.API_KEY_MAX_CHARS_DEFAULT },
]
// Unit-suffixed, comma-separated and trailing-garbage values are invalid: only a bare JavaScript number is accepted.
const INVALID_VALUES = ["soon", "-5", "0", "Infinity", "NaN", "", "   ", "12abc", "5ms", "30 s", "1,000", "1_000", "1 000", "5 apples", "1e999"]

// A config failure must be the typed, named ConfigError (not a bare Error)
// so callers and logs can tell it apart.
function assertConfigError(err, label = "config error") {
  assert.ok(err instanceof config.ConfigError, `${label}: must be a ConfigError instance, got ${err?.constructor?.name}`)
  assert.equal(err.name, "ConfigError", `${label}: error name`)
}

const unsetAllKnobs = Object.fromEntries(NUMERIC_KNOBS.map((k) => [k.variable, null]))

test("numeric getters throw a plugin-attributed error naming variable, value, validity and remediation for every invalid value", async () => {
  for (const { variable, getter, dflt } of NUMERIC_KNOBS) {
    for (const value of INVALID_VALUES) {
      await withEnv({ ...unsetAllKnobs, [variable]: value }, () => {
        let err
        try {
          config[getter]()
        } catch (e) {
          err = e
        }
        const label = `${getter} with ${variable}=${JSON.stringify(value)}`
        assert.ok(err instanceof Error, `${label} must throw`)
        assertConfigError(err, label)
        assert.match(err.message, /^zai-multi-account: /, `${label}: plugin attribution`)
        assert.ok(err.message.includes(variable), `${label}: names the variable, got: ${err.message}`)
        assert.ok(err.message.includes(JSON.stringify(value)), `${label}: names the offending value, got: ${err.message}`)
        assert.match(err.message, /positive finite number/, `${label}: states what is valid`)
        assert.ok(err.message.includes(`unset it to use the default ${dflt}`), `${label}: remediation names the default, got: ${err.message}`)
      })
    }
  }
})

test("the offending value is bounded: a leading prefix and a truncation marker survive, the rest is cut", async () => {
  const huge = "x".repeat(5000)
  await withEnv({ ZAI_QUOTA_POLL_MS: huge }, () => {
    assert.throws(
      () => config.quotaPollMs(),
      (err) => {
        assertConfigError(err, "truncated-value error")
        assert.ok(err.message.includes("ZAI_QUOTA_POLL_MS"), `names the variable, got: ${err.message}`)
        assert.ok(err.message.includes(`"${"x".repeat(10)}`), `keeps the leading chars of the JSON-quoted value, got: ${err.message}`)
        assert.ok(err.message.includes("...(truncated)"), `marks the truncation, got: ${err.message}`)
        assert.ok(err.message.length < 500, `bounded length, got ${err.message.length}`)
        assert.ok(!err.message.includes(huge), "the full value must not be echoed")
        return true
      },
    )
  })
})

// The echo bound is applied to the JSON-QUOTED form of the value (the two
// quote characters and any escape backslashes count): at most ECHO_LIMIT
// characters of it are echoed, then the exact marker. Pinned here as the
// contract; src/config.js owns the implementation.
const ECHO_LIMIT = 64
const TRUNCATION_MARKER = "...(truncated)"
const ALPHABET = "abcdefghijklmnopqrstuvwxyz"

// A non-numeric value (always invalid) of exactly n characters with a distinct
// character at every position, so a wrong slice offset changes the echo.
function distinct(n) {
  return ALPHABET.repeat(Math.ceil(n / ALPHABET.length)).slice(0, n)
}

function expectedInvalidMessage(variable, echoed, dflt) {
  return (
    `${ATTRIBUTION_PREFIX}invalid ${variable}=${echoed}: must be a positive finite number. ` +
    `Set ${variable} to a positive number, or unset it to use the default ${dflt}`
  )
}

// raw -> exact echo. The JSON form is `"` + raw + `"` (ECHO_LIMIT chars when
// raw is ECHO_LIMIT - 2 long), so the cut falls one raw char later than raw.length.
const BOUNDARY_CASES = [
  { label: "json form ECHO_LIMIT-1 chars: whole", raw: distinct(ECHO_LIMIT - 3), echoed: `"${distinct(ECHO_LIMIT - 3)}"` },
  { label: "json form exactly ECHO_LIMIT chars: whole, no marker", raw: distinct(ECHO_LIMIT - 2), echoed: `"${distinct(ECHO_LIMIT - 2)}"` },
  { label: "json form ECHO_LIMIT+1 chars: first ECHO_LIMIT chars plus marker", raw: distinct(ECHO_LIMIT - 1), echoed: `"${distinct(ECHO_LIMIT - 1)}${TRUNCATION_MARKER}` },
  { label: "json form ECHO_LIMIT+2 chars: first ECHO_LIMIT chars plus marker", raw: distinct(ECHO_LIMIT), echoed: `"${distinct(ECHO_LIMIT - 1)}${TRUNCATION_MARKER}` },
  { label: "huge value: first ECHO_LIMIT chars plus marker", raw: distinct(5000), echoed: `"${distinct(ECHO_LIMIT - 1)}${TRUNCATION_MARKER}` },
  // Each embedded quote is two characters in the JSON form: 31 quotes -> 2 + 62 = 64 chars (whole).
  { label: "escaped quotes: json form exactly ECHO_LIMIT chars, whole", raw: '"'.repeat(31), echoed: `"${'\\"'.repeat(31)}"` },
  // 32 quotes -> 66 chars: the cut falls between a backslash and its quote.
  { label: "escaped quotes: json form over ECHO_LIMIT, cut mid-escape", raw: '"'.repeat(32), echoed: `"${'\\"'.repeat(31)}\\${TRUNCATION_MARKER}` },
]

test("the echoed value is bounded to exactly ECHO_LIMIT characters of its JSON form, then the exact marker - for every knob", async () => {
  for (const { variable, getter, dflt } of NUMERIC_KNOBS) {
    for (const { label, raw, echoed } of BOUNDARY_CASES) {
      await withEnv({ ...unsetAllKnobs, [variable]: raw }, () => {
        let err
        try {
          config[getter]()
        } catch (e) {
          err = e
        }
        const where = `${variable} / ${label}`
        assert.ok(err, `${where}: must throw`)
        assertConfigError(err, where)
        assert.equal(err.message, expectedInvalidMessage(variable, echoed, dflt), `${where}: exact message`)
        assert.equal(err.message.includes(TRUNCATION_MARKER), echoed.endsWith(TRUNCATION_MARKER), `${where}: marker present iff truncated`)
      })
    }
  }
})

test("unset numeric env yields the documented default for every knob", async () => {
  await withEnv(unsetAllKnobs, () => {
    for (const { getter, dflt } of NUMERIC_KNOBS) assert.equal(config[getter](), dflt, getter)
  })
})

test("valid numeric env is honored, including fractional and fleet-sized values", async () => {
  for (const { variable, getter } of NUMERIC_KNOBS) {
    await withEnv({ ...unsetAllKnobs, [variable]: "777" }, () => assert.equal(config[getter](), 777, getter))
    await withEnv({ ...unsetAllKnobs, [variable]: "0.5" }, () => assert.equal(config[getter](), 0.5, getter))
  }
  await withEnv(
    { ...unsetAllKnobs, ZAI_QUOTA_WAIT_MAX_MS: FLEET_QUOTA_WAIT_MAX_MS, ZAI_MAX_RETRY_ATTEMPTS: FLEET_MAX_RETRY_ATTEMPTS },
    () => {
      assert.doesNotThrow(() => config.validateConfig())
      assert.equal(config.quotaWaitMaxMs(), 691200000)
      assert.equal(config.maxRetryAttempts(), 2400)
    },
  )
})

// The accepted grammar is JavaScript Number() syntax (not "digits only"): exponent and hex forms are
// accepted exactly as the pre-validation num() helper accepted them, and any magnitude that is a finite
// number > 0 is valid - there is no upper or lower bound beyond that.
const ACCEPTED_NUMBER_TEXT = [
  { text: "1e300", value: 1e300 },
  { text: "1e-9", value: 1e-9 },
  { text: "5e-324", value: Number.MIN_VALUE },
  { text: "1.7976931348623157e308", value: Number.MAX_VALUE },
  { text: "1e3", value: 1000 },
  { text: "0x10", value: 16 },
  { text: "0b101", value: 5 },
  { text: "0o17", value: 15 },
  { text: " 42 ", value: 42 },
]

test("the accepted grammar is JavaScript Number() syntax: huge, tiny, exponent and hex values are valid for every knob", async () => {
  for (const { variable, getter } of NUMERIC_KNOBS) {
    for (const { text, value } of ACCEPTED_NUMBER_TEXT) {
      await withEnv({ ...unsetAllKnobs, [variable]: text }, () => {
        assert.equal(config[getter](), value, `${variable}=${JSON.stringify(text)}`)
        assert.doesNotThrow(() => config.validateConfig(), `validateConfig with ${variable}=${JSON.stringify(text)}`)
      })
    }
  }
})

test("validateConfig passes with all numeric env unset and with all valid", async () => {
  await withEnv(unsetAllKnobs, () => assert.doesNotThrow(() => config.validateConfig()))
  const valid = Object.fromEntries(NUMERIC_KNOBS.map((k) => [k.variable, "42"]))
  await withEnv(valid, () => assert.doesNotThrow(() => config.validateConfig()))
})

test("validateConfig throws for each knob when that knob alone is invalid", async () => {
  for (const { variable } of NUMERIC_KNOBS) {
    await withEnv({ ...unsetAllKnobs, [variable]: "-5" }, () => {
      assert.throws(() => config.validateConfig(), (err) => {
        assertConfigError(err, `validateConfig with ${variable}`)
        return err.message.includes(variable) && err.message.includes('"-5"')
      })
    })
  }
})

test("validateConfig fails on the first invalid knob in documented order", async () => {
  await withEnv({ ...unsetAllKnobs, ZAI_QUOTA_POLL_MS: "bad-poll", ZAI_ROTATE_COOLDOWN_MS: "bad-cooldown" }, () => {
    assert.throws(() => config.validateConfig(), (err) => {
      assertConfigError(err, "validateConfig first-invalid")
      return err.message.includes("ZAI_QUOTA_POLL_MS") && !err.message.includes("ZAI_ROTATE_COOLDOWN_MS")
    })
  })
})

// The validation order is the one src/config.js documents (the validateConfig
// comment) and README.md states (the knob sentence): quota wait max,
// quota poll, max retry attempts, rotate cooldown, api key max chars. It is implicit in the order
// of the five calls in validateConfig, so it is asserted here as the
// documented order, over every adjacent pair.
const DOCUMENTED_VALIDATION_ORDER = ["ZAI_QUOTA_WAIT_MAX_MS", "ZAI_QUOTA_POLL_MS", "ZAI_MAX_RETRY_ATTEMPTS", "ZAI_ROTATE_COOLDOWN_MS", "ZAI_API_KEY_MAX_CHARS"]
const ADJACENT_PAIRS = DOCUMENTED_VALIDATION_ORDER.slice(1).map((second, i) => ({ first: DOCUMENTED_VALIDATION_ORDER[i], second }))

test("the documented validation order covers exactly the five numeric knobs", () => {
  assert.deepEqual([...DOCUMENTED_VALIDATION_ORDER].sort(), NUMERIC_KNOBS.map((k) => k.variable).sort())
  assert.equal(ADJACENT_PAIRS.length, 4)
})

for (const { first, second } of ADJACENT_PAIRS) {
  test(`validateConfig reports ${first} before ${second} when both are invalid`, async () => {
    await withEnv({ ...unsetAllKnobs, [first]: "bad-first", [second]: "bad-second" }, () => {
      assert.throws(() => config.validateConfig(), (err) => {
        assertConfigError(err, `validateConfig ${first} before ${second}`)
        assert.ok(err.message.includes(`${first}="bad-first"`), `names the earlier knob ${first}, got: ${err.message}`)
        assert.ok(!err.message.includes(second), `must not name the later knob ${second}, got: ${err.message}`)
        return true
      })
    })
  })
}

test("validateConfig with every knob invalid reports the first knob in the documented order", async () => {
  const allBad = Object.fromEntries(DOCUMENTED_VALIDATION_ORDER.map((v) => [v, `bad-${v}`]))
  await withEnv(allBad, () => {
    assert.throws(() => config.validateConfig(), (err) => {
      assertConfigError(err, "validateConfig all-invalid")
      assert.ok(err.message.includes(DOCUMENTED_VALIDATION_ORDER[0]), `names ${DOCUMENTED_VALIDATION_ORDER[0]}, got: ${err.message}`)
      for (const later of DOCUMENTED_VALIDATION_ORDER.slice(1)) assert.ok(!err.message.includes(later), `must not name ${later}, got: ${err.message}`)
      return true
    })
  })
})

// --- attribution prefix: present exactly once ---

test("every ConfigError message carries the attribution prefix exactly once", async () => {
  for (const { variable, getter } of NUMERIC_KNOBS) {
    for (const value of INVALID_VALUES) {
      await withEnv({ ...unsetAllKnobs, [variable]: value }, () => {
        assert.throws(() => config[getter](), (err) => {
          assertAttributedOnce(err.message, `${variable}=${JSON.stringify(value)}`)
          return true
        })
      })
    }
  }
})

test("a ConfigError built directly carries the prefix exactly once, and pluginError does too", () => {
  assert.equal(new config.ConfigError("boom").message, `${ATTRIBUTION_PREFIX}boom`)
  assert.equal(pluginError("boom").message, `${ATTRIBUTION_PREFIX}boom`)
  assert.equal(config.PLUGIN_ERROR_PREFIX, ATTRIBUTION_PREFIX, "the shared prefix constant is the documented attribution text")
})

test("ConfigError is a direct Error subclass; pluginError is a plain, differently-typed Error", () => {
  assert.equal(Object.getPrototypeOf(config.ConfigError), Error, "ConfigError extends Error directly")
  const err = new config.ConfigError("boom")
  assert.equal(err.constructor, config.ConfigError)
  assert.ok(!(err instanceof TypeError) && !(err instanceof RangeError), "not a TypeError/RangeError")
  const plain = pluginError("boom")
  assert.ok(!(plain instanceof config.ConfigError), "pluginError must not masquerade as a ConfigError")
  assert.equal(plain.name, "Error")
  assert.equal(plain.constructor, Error)
})

test("setup() rejects before registering any hook when a numeric knob is invalid", async () => {
  for (const { variable } of NUMERIC_KNOBS) {
    await withEnv({ ...unsetAllKnobs, [variable]: "" }, async () => {
      const { ctx, hooks } = makeCtx()
      await assert.rejects(
        () => mod.default.setup(ctx),
        (err) => {
          assertConfigError(err, `setup() with invalid ${variable}`)
          return /^zai-multi-account: /.test(err.message) && err.message.includes(variable)
        },
      )
      assert.equal(hooks.size, 0, `no hook may be registered when ${variable} is invalid`)
    })
  }
})

test("setup() rejects before pool discovery when a numeric knob is invalid", async () => {
  writePool("zai-max-cfg-probe", [{ label: "p", type: "plan", apiKey: "cfgP-key-alpha-1" }])
  await withEnv({ ...unsetAllKnobs, ZAI_MAX_RETRY_ATTEMPTS: "0" }, async () => {
    const before = readLog().filter((l) => l.event === "plugin_loaded" && l.providerID === "zai-max-cfg-probe").length
    const { ctx } = makeCtx()
    await assert.rejects(() => mod.default.setup(ctx), (err) => {
      assertConfigError(err, "setup() pre-discovery")
      return /ZAI_MAX_RETRY_ATTEMPTS/.test(err.message)
    })
    const after = readLog().filter((l) => l.event === "plugin_loaded" && l.providerID === "zai-max-cfg-probe").length
    assert.equal(after, before, "an invalid knob must fail before any pool is announced")
  })
})

test("setup() succeeds with the fleet values", async () => {
  await withEnv({ ...unsetAllKnobs, ZAI_QUOTA_WAIT_MAX_MS: FLEET_QUOTA_WAIT_MAX_MS, ZAI_MAX_RETRY_ATTEMPTS: FLEET_MAX_RETRY_ATTEMPTS }, async () => {
    const { ctx } = makeCtx()
    const cleanup = await mod.default.setup(ctx)
    assert.equal(typeof cleanup, "function")
    cleanup()
  })
})

test("blank ZAI_QUOTA_WAIT_DISABLED / ZAI_MULTI_ACCOUNT_LOG / ZAI_ACCOUNTS_DIR semantics are unchanged", async () => {
  await withEnv({ ZAI_QUOTA_WAIT_DISABLED: "", ZAI_MULTI_ACCOUNT_LOG: "", ZAI_ACCOUNTS_DIR: "" }, () => {
    assert.equal(config.quotaWaitEnabled(), true)
    assert.equal(config.logPath(), null)
    assert.match(config.accountsDir(), /\.local\/share\/opencode$/)
  })
})

// --- fail-fast message contract ---

test("failFastMessage is the exact documented contract text", () => {
  assert.equal(
    config.failFastMessage("zai-max-brim", "/pools/zai-accounts-zai-max-brim.json", "is missing or empty"),
    'provider "zai-max-brim" has no usable keys: pool file /pools/zai-accounts-zai-max-brim.json is missing or empty. ' +
      "Provision a key with: aws ssm get-parameter --name /brimcapitalgroup/zai-max-brim/api-key --with-decryption " +
      'then write the pool file /pools/zai-accounts-zai-max-brim.json as {"accounts":[{"label":"<plan>","type":"plan","apiKey":"<key from SSM>"}]} (chmod 600)',
  )
})

test("the provider prefix is exactly zai-max- (a lookalike without the dash is not owned)", () => {
  assert.equal(config.PROVIDER_PREFIX, "zai-max-")
})

test("failFastMessage names provider, pool path, the SSM command, and the pool shape", () => {
  const providerID = "zai-max-brim"
  const thrown = pluginError(config.failFastMessage(providerID, pathOf(providerID), "is missing or empty"))
  const msg = thrown.message
  assert.match(msg, /zai-multi-account: provider "zai-max-brim" has no usable keys/)
  assert.match(msg, /zai-accounts-zai-max-brim\.json is missing or empty/)
  assert.match(msg, /aws ssm get-parameter --name \/brimcapitalgroup\/zai-max-brim\/api-key --with-decryption/)
  assert.match(msg, /\{"accounts":\[\{"label":"<plan>","type":"plan","apiKey":"<key from SSM>"\}\]\}/)
  assert.match(msg, /chmod 600/)
})

// --- key masking ---

// maskKey boundaries derive from the exported constants (no hand-copied numbers).
const { MASK_MIN_LENGTH, MASK_VISIBLE_CHARS } = config
const MASK_PLACEHOLDER = "****"

// A fabricated key of exactly `chars` Unicode code points: a distinctive
// leading token (so a leaked leading fragment is detectable) followed by a
// varied filler and a distinctive tail.
function keyOfLength(chars) {
  const head = ["lead", "tok"].join("")
  const tail = ["t", "a", "i", "l"].join("")
  const filler = Array.from({ length: Math.max(0, chars - head.length - tail.length) }, (_, i) => String.fromCharCode(97 + (i % 26))).join("")
  const key = Array.from(`${head}${filler}${tail}`).slice(0, chars).join("")
  assert.equal(Array.from(key).length, chars, "fixture length precondition")
  return key
}

// No leading fragment of the key (any prefix of 1..N characters, N = what the
// old leading-characters mask exposed or more) may survive in the masked output.
function assertNoLeadingFragment(key, masked) {
  const chars = Array.from(key)
  for (let n = 1; n <= Math.min(chars.length, MASK_VISIBLE_CHARS + 4); n += 1) {
    const fragment = chars.slice(0, n).join("")
    if (n === 1) continue // a one-character prefix can coincide with a tail character by chance; longer ones cannot
    assert.ok(!masked.includes(fragment), `masked output ${JSON.stringify(masked)} leaks the leading fragment ${JSON.stringify(fragment)}`)
  }
}

test("the mask constants are declared once in config: a minimum length and a visible-tail width", () => {
  assert.equal(typeof MASK_MIN_LENGTH, "number")
  assert.equal(typeof MASK_VISIBLE_CHARS, "number")
  assert.ok(Number.isInteger(MASK_MIN_LENGTH) && Number.isInteger(MASK_VISIBLE_CHARS))
  assert.ok(MASK_MIN_LENGTH > MASK_VISIBLE_CHARS * 2, "the revealed tail must be a small part of the smallest masked key")
})

test("maskKey: a key one character below MASK_MIN_LENGTH reveals nothing", () => {
  const key = keyOfLength(MASK_MIN_LENGTH - 1)
  assert.equal(maskKey(key), MASK_PLACEHOLDER)
})

test("maskKey: a key of exactly MASK_MIN_LENGTH reveals exactly the last MASK_VISIBLE_CHARS characters and no leading character", () => {
  const key = keyOfLength(MASK_MIN_LENGTH)
  const masked = maskKey(key)
  assert.equal(masked, `${MASK_PLACEHOLDER}...${key.slice(-MASK_VISIBLE_CHARS)}`)
  assert.ok(!masked.startsWith(key[0]), "no leading character")
  assertNoLeadingFragment(key, masked)
})

test("maskKey: one above MASK_MIN_LENGTH and a long key reveal only the last MASK_VISIBLE_CHARS characters", () => {
  for (const chars of [MASK_MIN_LENGTH + 1, MASK_MIN_LENGTH * 4, 10000]) {
    const key = keyOfLength(chars)
    const masked = maskKey(key)
    assert.equal(masked, `${MASK_PLACEHOLDER}...${key.slice(-MASK_VISIBLE_CHARS)}`, `length ${chars}`)
    assert.ok(masked.length < MASK_PLACEHOLDER.length + 3 + MASK_VISIBLE_CHARS + 1, "the output size does not grow with the key")
    assertNoLeadingFragment(key, masked)
  }
})

test("maskKey: the old full-exposure cases (an 8-character key, and anything shorter than the minimum) reveal nothing", () => {
  for (const chars of [1, 4, 7, 8, 12, MASK_MIN_LENGTH - 1]) {
    const key = keyOfLength(chars)
    assert.equal(maskKey(key), MASK_PLACEHOLDER, `a ${chars}-character key`)
  }
})

test("maskKey: the empty string and non-string input yield the placeholder", () => {
  for (const junk of ["", undefined, null, 42, true, {}, [], ["a".repeat(MASK_MIN_LENGTH)], Symbol("s"), 10n]) {
    assert.equal(maskKey(junk), MASK_PLACEHOLDER, `maskKey(${typeof junk})`)
  }
})

test("maskKey counts and slices by Unicode code points, so a multi-byte key is never split mid-character", () => {
  // Emoji are 2 UTF-16 units each; CJK are 1 unit but 3 UTF-8 bytes.
  for (const glyph of ["\u{1F511}", "\u{4E2D}"]) {
    const below = glyph.repeat(MASK_MIN_LENGTH - 1)
    const exact = glyph.repeat(MASK_MIN_LENGTH)
    assert.equal(maskKey(below), MASK_PLACEHOLDER, `${MASK_MIN_LENGTH - 1} code points of ${glyph}`)
    const masked = maskKey(exact)
    assert.equal(masked, `${MASK_PLACEHOLDER}...${glyph.repeat(MASK_VISIBLE_CHARS)}`, `${MASK_MIN_LENGTH} code points of ${glyph}`)
    assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(masked), "no lone surrogate")
  }
  // An emoji key whose UTF-16 length is >= the minimum but whose code-point length is below it reveals nothing.
  const halfLength = Math.ceil(MASK_MIN_LENGTH / 2) + 1
  const emoji = "\u{1F511}".repeat(halfLength)
  assert.ok(emoji.length >= MASK_MIN_LENGTH && Array.from(emoji).length < MASK_MIN_LENGTH, "fixture precondition")
  assert.equal(maskKey(emoji), MASK_PLACEHOLDER)
})

// --- superseded v1 surfaces stay gone ---

test("no legacy env names remain: ZAI_ACCOUNTS_PATH and ZAI_QUOTA_WAIT_POLL_MS are retired", async () => {
  const indexSource = readFileSync(new URL("../index.js", import.meta.url), "utf-8")
  const src = await import("../src/config.js")
  assert.ok(!indexSource.includes("ZAI_ACCOUNTS_PATH"), "the v1 pool-path env is retired")
  assert.ok(!indexSource.includes("ZAI_QUOTA_WAIT_POLL_MS"), "the v1 poll env is retired (renamed ZAI_QUOTA_POLL_MS)")
  assert.equal(typeof src.accountsDir, "function")
})

test("the ported helpers remain importable (zai-quota, request-body, model-profiles)", async () => {
  const quota = await import("../src/zai-quota.js")
  const body = await import("../src/request-body.js")
  const profiles = await import("../src/model-profiles.js")
  assert.equal(typeof quota.quotaWaitMs, "function")
  assert.equal(typeof body.withProfileBody, "function")
  assert.equal(typeof profiles.applyProfileToBody, "function")
  assert.equal(typeof profiles.resolveProfile, "function")
})

// --- log helpers ---

test("errText prefers a non-empty message and otherwise stringifies the value", () => {
  assert.equal(errText(new Error("boom")), "boom")
  assert.equal(errText(new Error("")), "Error", "an empty message falls through to String(err)")
  assert.equal(errText("plain"), "plain")
  assert.equal(errText(null), "null", "null must not throw")
  assert.equal(errText(undefined), "undefined", "undefined must not throw")
})

test("isSubscriptionEndpoint matches the /coding/ path segment only, and never throws on non-strings", () => {
  assert.equal(isSubscriptionEndpoint("https://api.z.ai/api/coding/paas/v4/chat/completions"), true)
  assert.equal(isSubscriptionEndpoint("https://api.z.ai/api/paas/v4/chat/completions"), false)
  assert.equal(isSubscriptionEndpoint("https://api.z.ai/api/encoding/v4/x"), false, "a lookalike segment is not /coding/")
  assert.equal(isSubscriptionEndpoint(undefined), false)
  assert.equal(isSubscriptionEndpoint(null), false)
})

test("requestUrl normalizes strings and Request objects, and yields an empty string for unparseable input", () => {
  assert.equal(requestUrl("https://api.z.ai"), "https://api.z.ai/", "normalized through URL")
  assert.equal(requestUrl(new Request("https://api.z.ai/a/b")), "https://api.z.ai/a/b")
  assert.equal(requestUrl("not a url"), "")
})

test("logLine writes one JSON line with an ISO timestamp to stderr when no log path is configured (nothing on stdout)", () => {
  const logModule = new URL("../src/log.js", import.meta.url).href
  const env = { ...process.env }
  delete env.ZAI_MULTI_ACCOUNT_LOG
  const child = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", `import { logLine } from ${JSON.stringify(logModule)}; logLine({ event: "probe", providerID: "zai-max-x" })`],
    { env, encoding: "utf8" },
  )
  assert.equal(child.status, 0, `child failed: ${child.stderr}`)
  assert.equal(child.stdout, "", "nothing goes to stdout")
  assert.ok(child.stderr.endsWith("\n"), "the line is newline-terminated")
  const lines = child.stderr.trimEnd().split("\n")
  assert.equal(lines.length, 1)
  const entry = JSON.parse(lines[0])
  assert.equal(entry.event, "probe")
  assert.equal(entry.providerID, "zai-max-x")
  assert.equal(typeof entry.ts, "string")
  assert.equal(new Date(entry.ts).toISOString(), entry.ts, "ts is an ISO-8601 instant")
})

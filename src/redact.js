// The single scrubbing choke point for key material.
//
// Every pool apiKey the plugin sees is registered here (src/pool.js, before
// any validation, so even a REJECTED key is covered). Every error the plugin
// constructs (src/log.js pluginError, src/config.js ConfigError) and every
// log line (src/log.js logLine) is routed through scrub()/redactValue(), so a
// key can never reach a thrown message, a stack, a cause chain, the JSONL log,
// or stderr - whatever code path produced the text.
//
// Dependency-free and import-cycle-free by design: config.js, log.js and
// pool.js import this module; it imports none of them.
//
// What is registered for each secret: the value itself, its JSON-escaped form
// (how a serialized log line carries control characters), and every
// whitespace/control-character separated segment of at least
// MIN_SECRET_CHARS characters (a malformed key echoed by a runtime may be
// split or re-wrapped, but each long piece is still recognisable). Values and
// segments shorter than MIN_SECRET_CHARS are NOT registered: replacing a
// handful of characters everywhere would garble ordinary log text, and no
// real credential is that short. maskKey already treats such text as
// non-key material.
//
// Belt and braces for a credential that was never registered: any
// `Bearer <non-space run>` is scrubbed regardless.
import { types } from "node:util"

export const REDACTED = "[REDACTED]"
const BINARY_PLACEHOLDER = "[binary]"
const MAX_DEPTH_PLACEHOLDER = "[max-depth]"
const CIRCULAR_PLACEHOLDER = "[circular]"
const UNREADABLE_PLACEHOLDER = "[unreadable]"
const UNPRINTABLE_PLACEHOLDER = "[unprintable]"

// Shortest registered secret or segment (see the header comment).
export const MIN_SECRET_CHARS = 8

// Nesting bound for redactValue: deep enough for any realistic cause chain,
// finite so a hostile structure cannot stall a log call.
const MAX_DEPTH = 16

const SEGMENT_SEPARATOR = /[\s\u0000-\u001f\u007f]+/
const BEARER = /Bearer\s+\S+/g

const secrets = new Set()
let ordered = [] // registered values, longest first; rebuilt when the set grows

function add(value) {
  if (value.length < MIN_SECRET_CHARS || secrets.has(value)) return
  secrets.add(value)
}

// Registers a secret (and its derived forms). Non-strings and the empty
// string are ignored.
export function registerSecret(value) {
  if (typeof value !== "string" || value.length === 0) return
  const before = secrets.size
  add(value)
  add(JSON.stringify(value).slice(1, -1))
  for (const segment of value.split(SEGMENT_SEPARATOR)) {
    add(segment)
    add(JSON.stringify(segment).slice(1, -1))
  }
  if (secrets.size !== before) ordered = [...secrets].sort((a, b) => b.length - a.length)
}

function textOf(value) {
  if (typeof value === "string") return value
  try {
    return String(value)
  } catch {
    return UNPRINTABLE_PLACEHOLDER
  }
}

// Replaces every registered secret (longest first) and every Bearer
// credential with a fixed marker. Non-strings are coerced safely.
export function scrub(text) {
  let out = textOf(text)
  for (const secret of ordered) {
    if (out.includes(secret)) out = out.split(secret).join(REDACTED)
  }
  return out.replace(BEARER, `Bearer ${REDACTED}`)
}

function isBinary(value) {
  return ArrayBuffer.isView(value) || types.isAnyArrayBuffer(value)
}

function readProperty(source, key, depth, ancestors) {
  let raw
  try {
    raw = source[key]
  } catch {
    return UNREADABLE_PLACEHOLDER
  }
  return walk(raw, depth + 1, ancestors)
}

function plainObject(source, depth, ancestors, skip = []) {
  const out = {}
  for (const key of Object.keys(source)) {
    if (skip.includes(key)) continue
    out[scrub(key)] = readProperty(source, key, depth, ancestors)
  }
  return out
}

// An Error becomes a plain object: its own properties are scrubbed copies, so
// JSON.stringify never collapses it to {} and the message/stack/cause chain
// are covered. AggregateError members ride along as `errors`.
function errorObject(err, depth, ancestors) {
  const out = {
    name: readProperty(err, "name", depth, ancestors),
    code: readProperty(err, "code", depth, ancestors),
    message: readProperty(err, "message", depth, ancestors),
    stack: readProperty(err, "stack", depth, ancestors),
    cause: readProperty(err, "cause", depth, ancestors),
  }
  if ("errors" in err) out.errors = readProperty(err, "errors", depth, ancestors)
  return { ...plainObject(err, depth, ancestors, [...Object.keys(out), "errors"]), ...out }
}

function walk(value, depth, ancestors) {
  switch (typeof value) {
    case "string":
      return scrub(value)
    case "number":
    case "boolean":
    case "undefined":
      return value
    case "bigint":
    case "symbol":
      return scrub(textOf(value))
    case "function":
      return "[function]"
    default:
  }
  if (value === null) return null
  if (depth >= MAX_DEPTH) return MAX_DEPTH_PLACEHOLDER
  if (isBinary(value)) return BINARY_PLACEHOLDER
  if (ancestors.has(value)) return CIRCULAR_PLACEHOLDER
  ancestors.add(value)
  try {
    if (value instanceof Error || types.isNativeError(value)) return errorObject(value, depth, ancestors)
    if (Array.isArray(value)) return value.map((_, i) => readProperty(value, i, depth, ancestors))
    if (value instanceof Map) return [...value].map(([k, v]) => [walk(k, depth + 1, ancestors), walk(v, depth + 1, ancestors)])
    if (value instanceof Set) return [...value].map((v) => walk(v, depth + 1, ancestors))
    if (typeof value.toJSON === "function") return walk(value.toJSON(), depth + 1, ancestors)
    return plainObject(value, depth, ancestors)
  } finally {
    ancestors.delete(value)
  }
}

// A deep, cycle-safe, depth-bounded, scrubbed copy of a log object (or any
// value) that is safe to JSON.stringify. Strings and object keys are
// scrubbed, Errors become plain objects (cause chain and AggregateError
// members included), binary values become a fixed placeholder. Ordinary
// values never throw; a value whose structure cannot even be enumerated
// (a hostile Proxy) throws, and the caller drops the line instead of writing
// it unscrubbed.
export function redactValue(value) {
  return walk(value, 0, new Set())
}

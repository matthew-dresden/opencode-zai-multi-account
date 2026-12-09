// Structured JSONL logging + plugin-attributed errors.
//
// Every state transition the plugin makes is logged as one JSON line with a
// provider tag. Key material is scrubbed at ONE choke point (src/redact.js):
// every log line is redacted before it is serialized, and every error text
// built here (pluginError, errText) is scrubbed. The only key-derived text a
// log line may carry is the masked tail from maskKey (the last
// MASK_VISIBLE_CHARS characters of a key at least MASK_MIN_LENGTH long;
// nothing for a shorter key). The log sink is ZAI_MULTI_ACCOUNT_LOG (append)
// or stderr when unset. A line that cannot be redacted, serialized or written
// is DROPPED (never written unscrubbed): observability must never break a
// request, and that swallow is by design.
import { appendFileSync } from "node:fs"
import { logPath, PLUGIN_ERROR_PREFIX, MASK_MIN_LENGTH, MASK_VISIBLE_CHARS } from "./config.js"
import { redactValue, scrub } from "./redact.js"

const MASK_PLACEHOLDER = "****"

// The masked form of a key for log lines: fixed `****...` plus the last
// MASK_VISIBLE_CHARS characters, or just `****` for a key shorter than
// MASK_MIN_LENGTH (and for non-string or empty input). Counted and sliced by
// Unicode code points so a multi-byte key is never split mid-character.
export function maskKey(key) {
  if (typeof key !== "string") return MASK_PLACEHOLDER
  const points = Array.from(key)
  if (points.length < MASK_MIN_LENGTH) return MASK_PLACEHOLDER
  return `${MASK_PLACEHOLDER}...${points.slice(-MASK_VISIBLE_CHARS).join("")}`
}

export function logLine(obj) {
  try {
    const line = JSON.stringify({ ts: new Date().toISOString(), ...redactValue(obj) }) + "\n"
    const sink = logPath()
    if (sink) appendFileSync(sink, line)
    else process.stderr.write(line)
  } catch {}
}

// Auth-path failures surface with this prefix so a live-session failure is
// unmistakably the plugin's. The message is scrubbed at construction.
export function pluginError(message) {
  return new Error(scrub(`${PLUGIN_ERROR_PREFIX}${message}`))
}

export function errText(err) {
  return scrub(err?.message || String(err))
}

// The errno-style code of a failure, or "UNKNOWN" for an error that carries
// none (so a log line always names a code).
export function errCode(err) {
  return err?.code ?? "UNKNOWN"
}

// The /coding/ gate: quota hold-and-resume applies only to the subscription
// endpoint family (same gate as v1), so a 429 from any other endpoint
// surfaces to the host default.
export function isSubscriptionEndpoint(url) {
  return typeof url === "string" && url.includes("/coding/")
}

export function requestUrl(input) {
  try {
    return input instanceof Request ? input.url : new URL(String(input)).href
  } catch {
    return ""
  }
}

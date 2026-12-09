// Tunables and path derivation for the zai-multi-account plugin.
//
// Every behavior knob is environment-driven with a documented default - no
// behavioral literals at call sites. All values are read lazily at use time
// (getter functions), so operators and tests can retune the process env
// without restarting or re-importing the module. An UNSET numeric knob yields
// its documented default; a SET but invalid one (not a finite number > 0,
// blank included) throws a ConfigError - never a silent default.
import { homedir } from "node:os"
import { join } from "node:path"
import { scrub } from "./redact.js"

// The plugin owns auth for every provider whose id starts with this prefix
// (today: zai-max-brim, zai-max-accordion; tomorrow: any zai-max-*).
export const PROVIDER_PREFIX = "zai-max-"

// Secrets broker root: each provider's key is minted into
// /brimcapitalgroup/<providerID>/api-key and operators derive the pool file
// from it. The error contract names this command (see failFastMessage).
export const SSM_PARAM_ROOT = "/brimcapitalgroup"

// Attribution prefix shared with log.js's pluginError (log.js imports this
// module, so the error type lives here to avoid a circular import).
export const PLUGIN_ERROR_PREFIX = "zai-multi-account: "

// Env values echoed into error messages are bounded so a hostile or
// accidental megabyte value cannot flood logs. Config values are not secrets.
const MAX_ECHOED_VALUE_CHARS = 64

// Key masking, declared once (src/log.js maskKey applies them): a key with
// fewer than MASK_MIN_LENGTH characters reveals NOTHING (fixed placeholder);
// a longer key reveals ONLY its last MASK_VISIBLE_CHARS characters - never any
// leading character. Characters are Unicode code points, not UTF-16 units.
export const MASK_MIN_LENGTH = 16
export const MASK_VISIBLE_CHARS = 4

// Every ConfigError message is scrubbed of registered key material at
// construction (src/redact.js is the one choke point; ConfigError extends
// Error directly, so it cannot go through log.js pluginError).
export class ConfigError extends Error {
  constructor(message) {
    super(scrub(`${PLUGIN_ERROR_PREFIX}${message}`))
    this.name = "ConfigError"
  }
}

function echoValue(raw) {
  const json = JSON.stringify(raw)
  return json.length > MAX_ECHOED_VALUE_CHARS ? `${json.slice(0, MAX_ECHOED_VALUE_CHARS)}...(truncated)` : json
}

// The one parse path for every numeric knob. Unset -> the documented default.
// Set -> must be a finite number > 0, else throw naming the variable, the
// offending value, what is valid, and the remediation. A blank value is set,
// therefore invalid (Number("") is 0, which is rejected like any non-positive).
function numericEnv(variable, fallback) {
  const raw = process.env[variable]
  if (raw === undefined) return fallback
  const n = Number(raw)
  if (Number.isFinite(n) && n > 0) return n
  throw new ConfigError(
    `invalid ${variable}=${echoValue(raw)}: must be a positive finite number. ` +
      `Set ${variable} to a positive number, or unset it to use the default ${fallback}`,
  )
}

// ZAI_ACCOUNTS_DIR: base directory for pool files. Override exists for tests
// and for operators who keep pools outside the opencode data dir.
export function accountsDir() {
  return process.env.ZAI_ACCOUNTS_DIR || join(homedir(), ".local/share/opencode")
}

// Pool file for one provider: <dir>/zai-accounts-<providerID>.json
export function poolPath(providerID) {
  return join(accountsDir(), `zai-accounts-${providerID}.json`)
}

// ZAI_LIMITS_FILE: the estate-rendered zai-limits.json document (provider
// concurrency caps; see src/limits.js). Override exists for tests and for
// operators who keep the document outside the opencode data dir. An unset
// or empty value falls back to the same base dir as the pool files. The
// house lazy-knob rule applies: the path is derived fresh at every use, so
// a retune applies without a restart.
export function limitsPath() {
  const override = process.env.ZAI_LIMITS_FILE
  if (override) return override
  return join(accountsDir(), "zai-limits.json")
}

// Remediation command named by the fail-fast error (the key lives in SSM;
// the pool file is derived from it - see README's re-derive recipe).
export function ssmCommand(providerID) {
  return `aws ssm get-parameter --name ${SSM_PARAM_ROOT}/${providerID}/api-key --with-decryption`
}

// ZAI_QUOTA_WAIT_DISABLED=1: hold-and-resume off; a 429 then surfaces to the
// host default retry policy instead of being held.
export function quotaWaitEnabled() {
  return process.env.ZAI_QUOTA_WAIT_DISABLED !== "1"
}

// ZAI_QUOTA_WAIT_MAX_MS: total hold cap per request across all hold episodes
// (default 6h).
export function quotaWaitMaxMs() {
  return numericEnv("ZAI_QUOTA_WAIT_MAX_MS", 21600000)
}

// ZAI_QUOTA_POLL_MS: retry interval for a quota hold when the server sent no
// Retry-After (default 5 minutes).
export function quotaPollMs() {
  return numericEnv("ZAI_QUOTA_POLL_MS", 300000)
}

// ZAI_MAX_RETRY_ATTEMPTS: total attempt bound per request before the error
// surfaces (default 24).
export function maxRetryAttempts() {
  return numericEnv("ZAI_MAX_RETRY_ATTEMPTS", 24)
}

// ZAI_ROTATE_COOLDOWN_MS: how long a rate-limited (429) key is skipped during
// rotation (default 60s).
export function cooldownMs() {
  return numericEnv("ZAI_ROTATE_COOLDOWN_MS", 60000)
}

// Default for ZAI_API_KEY_MAX_CHARS (below).
export const API_KEY_MAX_CHARS_DEFAULT = 512

// ZAI_API_KEY_MAX_CHARS: the longest apiKey (in characters) a pool file may
// carry; a longer key is refused at load as `too-long` (default 512).
export function apiKeyMaxChars() {
  return numericEnv("ZAI_API_KEY_MAX_CHARS", API_KEY_MAX_CHARS_DEFAULT)
}

// Evaluates every numeric knob once so an invalid value fails the plugin
// load (setup) instead of surfacing mid-request. Throws the ConfigError of the
// first invalid knob (quota wait max, quota poll, max retry attempts, cooldown,
// api key max chars).
export function validateConfig() {
  quotaWaitMaxMs()
  quotaPollMs()
  maxRetryAttempts()
  cooldownMs()
  apiKeyMaxChars()
}

// ZAI_MULTI_ACCOUNT_LOG: JSONL log destination; stderr when unset.
export function logPath() {
  return process.env.ZAI_MULTI_ACCOUNT_LOG || null
}

// The plugin-attributed error text for a pool that cannot serve a request.
// The message names the provider, the expected pool path, and the SSM
// remediation command - the complete fail-fast contract (replaces the v1
// fail-soft empty-pool passthrough; no silent unauthenticated requests, ever).
export function failFastMessage(providerID, path, detail) {
  return (
    `provider "${providerID}" has no usable keys: pool file ${path} ${detail}. ` +
    `Provision a key with: ${ssmCommand(providerID)} ` +
    `then write the pool file ${path} as {"accounts":[{"label":"<plan>","type":"plan","apiKey":"<key from SSM>"}]} (chmod 600)`
  )
}

// Shared test helper (a plain module, not a test file): the plugin
// attribution contract. Every plugin-raised error and every logged plugin
// error line starts with this exact prefix, exactly once.
import assert from "node:assert/strict"

export const ATTRIBUTION_PREFIX = "zai-multi-account: "

export function occurrences(haystack, needle) {
  return haystack.split(needle).length - 1
}

export function assertAttributedOnce(text, label) {
  assert.ok(text.startsWith(ATTRIBUTION_PREFIX), `${label}: must start with the attribution prefix, got: ${text}`)
  assert.equal(occurrences(text, ATTRIBUTION_PREFIX), 1, `${label}: the attribution prefix must appear exactly once, got: ${text}`)
}

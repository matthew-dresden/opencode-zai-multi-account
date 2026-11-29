// Unit tests: the host allowlist gate (fail-closed).
//
// The declared z.ai hosts are the hosts the plugin's own provider config
// documents: README "baseURL": "https://api.z.ai/api/coding/paas/v4"
// (the same host serves the non-coding /api/paas/v4 family). Injection
// may only happen for that host. Everything else fails closed: any other
// host (lookalike subdomains, other domains, nonstandard ports), any
// unparseable URL, and any URL without a host must yield false - no
// injection, no mutation, and never a throw.
import { test } from "node:test"
import assert from "node:assert/strict"

import { ALLOWED_HOSTS, hostOf, isAllowedHost } from "../src/host-allowlist.js"

test("the allowlist is exactly the declared provider-config z.ai hosts", () => {
  assert.deepEqual([...ALLOWED_HOSTS].sort(), ["api.z.ai"])
})

test("the declared z.ai host is allowed in string and Request form", () => {
  assert.equal(isAllowedHost("https://api.z.ai/api/coding/paas/v4/chat/completions"), true)
  assert.equal(isAllowedHost("https://api.z.ai/api/paas/v4/chat/completions"), true)
  assert.equal(isAllowedHost(new Request("https://api.z.ai/api/coding/paas/v4/models")), true)
  assert.equal(isAllowedHost("https://API.Z.AI/path"), true, "URL hosts are case-normalized")
})

test("any other host is denied: lookalike subdomains, other domains, nonstandard ports", () => {
  assert.equal(isAllowedHost("https://api.z.ai.evil.example.com/path"), false, "a lookalike subdomain is not the declared host")
  assert.equal(isAllowedHost("https://evil.example.com/api/coding/paas/v4/chat/completions"), false)
  assert.equal(isAllowedHost("https://notz.ai/path"), false, "a suffix match must never count as the declared host")
  assert.equal(isAllowedHost("https://api.z.ai:8443/path"), false, "a nonstandard port is not the declared endpoint")
})

test("fail-closed: unparseable URLs, missing hosts, and unusable inputs are denied, never thrown", () => {
  assert.equal(isAllowedHost("not a url at all"), false)
  assert.equal(isAllowedHost(""), false)
  assert.equal(isAllowedHost("mailto:someone@example.com"), false, "a URL with no host is denied")
  assert.equal(isAllowedHost(null), false)
  assert.equal(isAllowedHost(undefined), false)
  assert.equal(isAllowedHost(123), false)
  assert.equal(isAllowedHost({}), false)
})

test("hostOf extracts the URL host for logging; empty string when nothing parseable", () => {
  assert.equal(hostOf("https://api.z.ai/x"), "api.z.ai")
  assert.equal(hostOf(new Request("https://api.z.ai:8443/x")), "api.z.ai:8443")
  assert.equal(hostOf("not a url"), "")
  assert.equal(hostOf("mailto:someone@example.com"), "")
  assert.equal(hostOf(undefined), "")
})

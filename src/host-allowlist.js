// Host allowlist for the Authorization injection (fail-closed).
//
// The plugin injects Authorization headers into outgoing http.request
// events for zai-max-* providers. This module is the gate in front of that
// injection: the header may only be set when the request URL's host is one
// of the z.ai hosts the plugin's own provider config declares. Any other
// host passes through untouched - no Authorization header, no mutation of
// the request or its body.
//
// Declared hosts (the provider config the plugin documents):
//   - api.z.ai  - README "baseURL": "https://api.z.ai/api/coding/paas/v4";
//     the same host serves the non-coding /api/paas/v4 endpoint family.
// (docs.z.ai is the documentation site, not an API endpoint: not on the
// allowlist.)
//
// Fail-closed contract: an unparseable URL, a URL without a host, or an
// unusable input (non-string, non-Request, undefined) yields false - no
// injection. Hosts match exactly after URL case-normalization: a lookalike
// subdomain (api.z.ai.evil.com), a suffix match (notz.ai), or a nonstandard
// port (api.z.ai:8443) is NOT the declared endpoint and is denied. The list
// is a constant, deliberately not an environment knob: an operator-
// widenable credential destination would widen the credential-leak surface.

// The declared z.ai API hosts (see the source citation above).
export const ALLOWED_HOSTS = new Set(["api.z.ai"])

// Best-effort host extraction for logging; "" when nothing parseable.
export function hostOf(input) {
  try {
    const url = input instanceof Request ? input.url : String(input)
    return new URL(url).host || ""
  } catch {
    return ""
  }
}

// The gate: true ONLY when the request URL's host is a declared z.ai host.
// Never throws - an unusable input fails closed.
export function isAllowedHost(input) {
  const host = hostOf(input)
  return host !== "" && ALLOWED_HOSTS.has(host.toLowerCase())
}

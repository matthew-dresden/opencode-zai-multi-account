// The verdict-gate caller's kit-pin binding (the zai #33 adjudication's
// tracked follow-up): the gate's kit pin is BOUND, not decorative. Three
// claims, each failing loud:
//   (a) the workflow pins the composite at a 40-hex sha, and that sha is the
//       manifest expectation of record below - a bump on either side alone
//       (workflow pin or expected pin) fails here, which is the drift
//       detection the adjudication requires (proven red-first: this test
//       landed red against the stale e565a65 pin and green only after the
//       workflow advanced to fc6b650).
//   (b) the pinned ref RESOLVES: the commit exists in the kit repository and
//       the verdict-gate action exists at that ref (network assertions
//       against api.github.com - the two fetches ride GITHUB_TOKEN when the
//       environment provides it, as Actions always does; anonymous
//       otherwise).
//   (c) the caller's declared kit surface (the with: mapping, including the
//       repo's required-checks literal) matches the pinned version: every
//       input the caller passes is declared by the pinned action.yml, every
//       declared input is required and is passed, and the composite runs the
//       gate module - so a kit-side surface change at the pin or a
//       caller-side drift fails here. The input KEYS are cross-asserted
//       against the pinned action's declared inputs, so even a lockstep
//       mirror bump (workflow and caller mirror edited together) cannot
//       smuggle an undeclared input past this test.
//
// House idiom (the release-caller and mutation-caller precedents): plain
// file assertions, zero YAML-parser libraries, zero dependencies; the
// resolve block is the one deliberate network surface, with a typed failure
// on any non-200 (rate limit included - export GITHUB_TOKEN locally). The
// resolve timeout is environment-configurable, never assumed infinite.
//
// Run: node --test tests/verdict-gate-caller.test.mjs
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, it } from "node:test"

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const callerPath = join(repoRoot, ".github", "workflows", "verdict-gate.yml")
const text = readFileSync(callerPath, "utf8")

// The pins and surfaces of record.
const KIT_REPO = "matthew-dresden/opencode-release-kit"
const ACTION_PATH = "actions/verdict-gate"
// The manifest expectation: the kit's merged main (the squash of kit PR
// #19, landed 2026.12.21; its actions/verdict-gate is byte-identical to
// the squash of kit PR #17, the never-skip gate) - the pin the fleet
// bump mandates. A
// workflow pin that drifts from this literal fails the binding assert
// below, and bumping this constant without moving the workflow (or vice
// versa) fails it too.
const EXPECTED_KIT_PIN = "3f4c87ea10450770a9c0e774ba87d952af783396"
const USES = new RegExp(
  `^        uses: ${KIT_REPO.replace("/", "\\/")}/${ACTION_PATH}@([0-9a-f]{40}) # 2026[.]12[.]21$`,
  "m",
)
const DECLARED_INPUTS = ["repo", "pr-number", "marker", "writer", "required-checks", "token"]
const WITH_ITEMS = [
  "repo: ${{ github.repository }}",
  "pr-number: ${{ github.event.pull_request.number }}",
  'marker: "VERDICT-PANEL: APPROVED"',
  "writer: ${{ vars.RELEASE_JUDGE_BOT_LOGIN }}",
  'required-checks: "pr-title, lint, build, test, license-check, tarball-check, actionlint, gitleaks full-history scan, Analyze (actions), Analyze (javascript-typescript), Analyze (python)"',
  "token: ${{ secrets.GITHUB_TOKEN }}",
]

describe("the verdict-gate caller's kit-pin binding (the zai #33 adjudication follow-up)", () => {
  it("pins the gate composite at a 40-hex sha with the fleet's version comment", () => {
    assert.match(text, USES, `unpinned or wrongly shaped kit reference in ${callerPath}`)
  })

  it("pins the manifest expectation of record (drift on either side fails here)", () => {
    const pinned = USES.exec(text)?.[1]
    assert.ok(pinned, "no kit pin to bind")
    assert.equal(pinned, EXPECTED_KIT_PIN, `the gate pin must be the manifest expectation ${EXPECTED_KIT_PIN} - bump the workflow and this test's constant together`)
    assert.match(text, new RegExp(`^# Pinned to kit main ${EXPECTED_KIT_PIN};`, "m"), "the header comment's pin literal must be the same sha as the uses: line - bump them together")
  })

  it("declares the kit surface in the pinned shape (the with: mapping, in order)", () => {
    const withStart = text.indexOf("        with:")
    assert.ok(withStart !== -1, "no with: mapping under the gate step")
    const items = text
      .slice(withStart + "        with:\n".length)
      .split("\n")
      .filter((line) => line.startsWith("          "))
      .map((line) => line.trimStart())
    assert.deepEqual(items, WITH_ITEMS, "the gate's with: mapping drifted from the pinned surface")
    assert.deepEqual(items.map((item) => item.slice(0, item.indexOf(":"))), DECLARED_INPUTS, "the caller's input keys must be exactly the pinned action's declared inputs - a caller input the pinned action.yml does not declare fails here even when the caller mirror and the kit pin move in lockstep")
  })

  it("keeps the gate's own job out of its waited set (a gate listing itself could never attest its own first run)", () => {
    const required = WITH_ITEMS.find((item) => item.startsWith("required-checks:"))
    assert.ok(required, "no required-checks input")
    assert.ok(!/verdict-gate/.test(required), "the gate must not wait on itself")
  })
})

describe("the pinned kit ref resolves (network: api.github.com; GITHUB_TOKEN used when present)", () => {
  // The resolve timeout is configuration, never a hard-coded assumption:
  // GATE_PIN_RESOLVE_TIMEOUT_MS overrides the 20000ms default.
  const RESOLVE_TIMEOUT_MS = Number(process.env.GATE_PIN_RESOLVE_TIMEOUT_MS ?? 20000)
  const API = "https://api.github.com"

  function api(path) {
    const headers = { Accept: "application/vnd.github+json", "User-Agent": "gate-pin-binding-test" }
    if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`
    return fetch(`${API}${path}`, { headers, signal: AbortSignal.timeout(RESOLVE_TIMEOUT_MS) })
  }

  async function apiJson(path, what) {
    const response = await api(path)
    if (!response.ok) {
      throw new Error(`GET ${path} for ${what} returned ${response.status} ${response.statusText} - typed resolve failure (rate-limited? export GITHUB_TOKEN)`)
    }
    return response.json()
  }

  it("the pinned commit exists in the kit repository at that sha", async () => {
    const commit = await apiJson(`/repos/${KIT_REPO}/commits/${EXPECTED_KIT_PIN}`, "the pinned kit commit")
    assert.equal(commit.sha, EXPECTED_KIT_PIN, "the kit API returned a different sha than the pin")
  })

  it("the pinned action exists at the pin and declares exactly the caller's surface", async () => {
    const file = await apiJson(`/repos/${KIT_REPO}/contents/${ACTION_PATH}/action.yml?ref=${EXPECTED_KIT_PIN}`, "the pinned action.yml")
    const actionYml = Buffer.from(file.content, "base64").toString("utf8")

    const lines = actionYml.split("\n")
    assert.ok(lines.some((line) => /^runs:/.test(line)), "no runs: block in the pinned action.yml")
    assert.ok(
      lines.some((line) => line === "  using: composite"),
      "the pinned action must stay composite (the gate runs no pull-request script)",
    )
    assert.ok(
      lines.some((line) => line.includes('verdict-gate.mjs"')),
      "the pinned composite must run the gate module verdict-gate.mjs",
    )

    const startIdx = lines.indexOf("inputs:")
    assert.ok(startIdx !== -1, "no inputs: block in the pinned action.yml")
    const declared = []
    let required = []
    for (let i = startIdx + 1; i < lines.length; i++) {
      const line = lines[i]
      if (/^[^\s#]/.test(line)) break
      const key = /^  ([a-z][a-z0-9-]*):/.exec(line)
      if (key) declared.push(key[1])
      const req = /^    required: (true|false)$/.exec(line)
      if (req) required.push(req[1] === "true")
    }
    assert.deepEqual(declared, DECLARED_INPUTS, "the pinned action's declared inputs drifted from the caller's surface")
    assert.ok(required.length === declared.length && required.every(Boolean), "every declared input must be required (the caller passes all of them)")
  })
})

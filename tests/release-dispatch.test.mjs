// The release dispatch path's shape (AzDO #3249): the per-repo listener that
// invokes the kit's release workflow on the post-Dependabot-merge dispatch,
// and the automerge plane's emission that wakes it. Plain file assertions
// (no mocks, no dependencies): each test reads the real committed files, so
// a drifted kit-ref, a listener reachable by any other trigger, a widened
// secret surface, an arming job that fires on closed pull requests, or a
// payload-shape mismatch between emitter and listener fails here.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { describe, it } from "node:test"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const listenerPath = join(repoRoot, ".github", "workflows", "release-dispatch-listener.yml")
const automergePath = join(repoRoot, ".github", "workflows", "dependabot-auto-merge.yml")
const listener = readFileSync(listenerPath, "utf8")
const automerge = readFileSync(automergePath, "utf8")

// The kit pin and the restated input: the SAME full 40-hex sha, by literal.
const USES = /^    uses: matthew-dresden\/opencode-release-kit\/\.github\/workflows\/release\.yml@([0-9a-f]{40}) # v\S+ \(kit main @ [0-9a-f]+, AzDO #3249/m

describe("the release dispatch listener (the post-Dependabot-merge release path)", () => {
  it("calls the kit's release workflow at a pinned 40-hex sha with a version comment", () => {
    assert.match(listener, USES, `unpinned or wrongly shaped kit reference in ${listenerPath}`)
  })

  it("restates the kit pin as the kit-ref input (the two shas are equal by literal) - a pin bump that skips the input fails loud", () => {
    const pinned = USES.exec(listener)?.[1]
    assert.ok(pinned, "no kit pin to restate")
    assert.match(
      listener,
      new RegExp(`^      kit-ref: ${pinned} # the same SHA the uses: line above pins$`, "m"),
      "the kit-ref input must be the same literal sha the uses: line pins - bump them together",
    )
  })

  it("triggers on repository_dispatch alone, and only the release-merge event type", () => {
    assert.match(listener, /^on:\n  repository_dispatch:\n    types: \[release-merge\]\n\npermissions: \{\}$/m)
    // The App-credential release path has exactly one entry: no push, no
    // workflow_dispatch, no pull_request trigger may appear beside it.
    assert.ok(
      !/^  (push|workflow_dispatch|pull_request|schedule|issue_comment|workflow_run):/m.test(listener),
      "the listener must have exactly one trigger: the release-merge repository_dispatch",
    )
  })

  it("the gate job declares the release-custody environment (the #269 custody reference), and it is the only environment declaration", () => {
    // A reusable-workflow call job cannot declare an environment (GitHub's
    // documented contract), so the listener's custody reference lives on the
    // gate job. The call job's by-name mapping (app-id / app-private-key)
    // evaluates in the caller's environment-less context: the repository-
    // level GH_APP_ID/GH_APP_PRIVATE_KEY pair feeds the kit's
    // dispatch-release mint, the release-custody environment's copies are
    // unread on this path (rotation targets the repo-level pair until the
    // owner's kit-side re-plumb), and the environment stands as the
    // custody-scoping scaffold.
    const envLines = listener.split("\n").filter((line) => /^\s*environment:/.test(line))
    assert.deepEqual(
      envLines,
      ["    environment: release-custody"],
      "exactly one environment declaration: the gate job's release-custody",
    )
    assert.match(listener, /^  gate:\n    environment: release-custody$/m, "the environment must sit on the gate job")
  })

  it("passes only the named App secrets (never secrets: inherit)", () => {
    assert.match(listener, /^      app-id: \$\{\{ secrets\.GH_APP_ID \}\}$/m)
    assert.match(listener, /^      app-private-key: \$\{\{ secrets\.GH_APP_PRIVATE_KEY \}\}$/m)
    const named = [...listener.matchAll(/^      (app-id|app-private-key):/gm)].map((m) => m[1])
    assert.deepEqual([...new Set(named)].sort(), ["app-id", "app-private-key"])
    assert.ok(!listener.includes("secrets: inherit"), "secrets: inherit is banned")
  })

  it("the release call job waits on the gate and grants exactly the nested jobs' read scope", () => {
    assert.match(listener, /^  release:\n    needs: \[gate\]\n    uses: matthew-dresden/m)
    assert.match(listener, /^    permissions:\n      contents: read$/m)
  })

  it("the gate refuses a payload without commit-title before the kit is invoked", () => {
    assert.match(listener, /COMMIT_TITLE: \$\{\{ github\.event\.client_payload\.commit-title \}\}/)
    assert.match(listener, /typed refusal - the release-merge dispatch carries no client_payload\.commit-title/)
  })
})

describe("the automerge plane's release emission (the dispatch emitter)", () => {
  it("adds closed to the pull_request types, and the arming job never fires on closed", () => {
    assert.match(automerge, /^    types: \[opened, reopened, ready_for_review, synchronize, closed\]$/m)
    const armingJob = automerge.slice(
      automerge.indexOf("  dependabot-auto-merge:"),
      automerge.indexOf("  emit-release-dispatch:"),
    )
    assert.match(armingJob, /github\.event\.action != 'closed'/, "the arming job must refuse closed pull requests")
  })

  it("emits exactly the listener's event type with the declared payload keys - extracted whole, so a substring-preserving rename fails here", () => {
    // The event type is extracted as the whole token and compared for
    // equality against the pinned name and against the listener's whole
    // subscribed list: a rename that merely preserves the old name as a
    // substring (release-merge -> release-merger) changes the extracted
    // value and fails this equality, instead of silently desynchronizing
    // the emitter from the listener.
    const emittedType = /-f event_type=([-A-Za-z0-9_]+)/.exec(automerge)?.[1]
    const subscribedTypes = /^    types: \[([^\]]+)\]$/m
      .exec(listener)?.[1]
      .split(",")
      .map((entry) => entry.trim())
    assert.equal(emittedType, "release-merge")
    assert.deepEqual(subscribedTypes, [emittedType])
    assert.match(automerge, /-f "client_payload\[commit-title\]=\$\{PR_TITLE\}"/)
    assert.match(automerge, /-f "client_payload\[merged-sha\]=\$\{MERGE_SHA\}"/)
    assert.match(automerge, /-f "client_payload\[pr-number\]=\$\{PR_NUMBER\}"/)
  })

  it("the emission guard fires on a merged Dependabot pull request merged by automation only", () => {
    const emissionJob = automerge.slice(automerge.indexOf("  emit-release-dispatch:"))
    assert.match(emissionJob, /github\.event\.pull_request\.merged == true/)
    assert.match(emissionJob, /github\.event\.pull_request\.user\.login == 'dependabot\[bot\]'/)
    // The empty-merger automation signature was observed on the pulls LIST
    // API surface; this guard reads the pull_request closed EVENT surface,
    // which may resolve the same merges to a named actor - dependabot[bot],
    // the GITHUB_TOKEN actor and the declared release bot cover the named
    // automation actors, and the live proof settles which surface the event
    // reports. A human's manual merge never emits.
    assert.match(emissionJob, /merged_by\.login == ''/)
    assert.match(emissionJob, /merged_by\.login == 'dependabot\[bot\]'/)
    assert.match(emissionJob, /merged_by\.login == 'github-actions\[bot\]'/)
    assert.match(emissionJob, /merged_by\.login == vars\.RELEASE_BOT_LOGIN/)
  })

  it("the emission rides the GITHUB_TOKEN (the App credentials never enter the automerge plane)", () => {
    const emissionJob = automerge.slice(automerge.indexOf("  emit-release-dispatch:"))
    assert.match(emissionJob, /GH_TOKEN: \$\{\{ secrets\.GITHUB_TOKEN \}\}/)
    assert.ok(!/GH_APP/.test(emissionJob), "no App secret may appear on the emission job")
  })
})

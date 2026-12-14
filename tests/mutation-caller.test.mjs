// The Mutation Report workflow caller's shape: the kit's StrykerJS mutation
// report (AzDO #2963 phase 1) as a SHA-pinned reusable-workflow caller. Plain
// file assertions (no mocks, no dependencies): each test reads the real
// committed files, so an unpinned kit reference, a widened permission
// surface, a score-failing threshold, a report-path drift or a
// command/script drift between stryker.config.json and package.json fails
// here.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { describe, it } from "node:test"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const callerPath = join(repoRoot, ".github", "workflows", "mutation-report.yml")
const caller = readFileSync(callerPath, "utf8")
const config = JSON.parse(readFileSync(join(repoRoot, "stryker.config.json"), "utf8"))
const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"))

// The kit pin: a full 40-hex sha with a version comment, never a branch/tag.
const USES = /^    uses: matthew-dresden\/opencode-release-kit\/\.github\/workflows\/mutation-report\.yml@([0-9a-f]{40}) # v\S+ \(kit @ [0-9a-f]+, AzDO #2963/m

describe("the Mutation Report workflow caller (the kit's mutation report, SHA-pinned)", () => {
  it("calls the kit's mutation-report workflow at a pinned 40-hex sha with a version comment", () => {
    assert.match(caller, USES, `unpinned or wrongly shaped kit reference in ${callerPath}`)
  })

  it("rides pull_request only, with empty workflow-level permissions", () => {
    assert.match(caller, /^on:\n  pull_request:\n\npermissions: \{\}$/m)
    assert.ok(!caller.includes("workflow_dispatch"), "the report is a pull-request report, not a manual one")
  })

  it("restates the kit pin as the kit-ref input (the two shas are equal by literal)", () => {
    const pinned = USES.exec(caller)?.[1]
    assert.ok(pinned, "no kit pin to restate")
    assert.match(
      caller,
      new RegExp(`^      kit-ref: ${pinned} # the same SHA the uses: line above pins$`, "m"),
      "the kit-ref input must be the same literal sha the uses: line pins - bump them together",
    )
  })

  it("keeps its concurrency group distinct from the kit workflow's group (same prefix deadlocks the nested run at load)", () => {
    assert.match(caller, /^  group: mutation-report-caller-\$\{\{ github\.event\.pull_request\.number \}\}$/m)
    assert.ok(!/^  group: mutation-report-\$\{/m.test(caller), "the caller group must not collide with the called workflow's group prefix")
  })

  it("grants the job contents: read - exactly what the called workflow's job requests", () => {
    assert.match(caller, /^jobs:\n  mutation-report:\n    uses: /m)
    const permissionsBlock = caller.match(/^jobs:\n  mutation-report:\n(?:    .*\n)*?    permissions:\n((?:      .*\n)+?)(?=    with:|\z)/m)?.[1]
    assert.ok(permissionsBlock, "the caller job must declare its permissions block")
    assert.deepEqual(
      permissionsBlock.trim().split("\n").map((line) => line.trim()),
      ["contents: read"],
      "the caller job must grant exactly contents: read - nothing more",
    )
    assert.ok(!/:\s*write\b/.test(caller), "no scope may be granted a write value anywhere in the caller (GitHub writes scopes as 'scope: write')")
  })

  it("passes no secrets (the run needs none)", () => {
    assert.ok(!caller.includes("secrets:"), "the mutation report needs no secrets")
  })
})

describe("the repo-local Stryker wiring (the caller wiring requirements)", () => {
  it("runs the command runner with a report-only threshold: break is null, never a score failure", () => {
    assert.equal(config.testRunner, "command")
    assert.equal(config.thresholds.break, null)
    assert.ok(config.thresholds.high > config.thresholds.low, "the high threshold must sit above low")
  })

  it("writes both reports under reports/mutation/ (the kit workflow uploads that directory)", () => {
    assert.equal(config.jsonReporter.fileName, "reports/mutation/mutation.json")
    assert.equal(config.htmlReporter.fileName, "reports/mutation/mutation.html")
    for (const reporter of ["html", "json"]) {
      assert.ok(config.reporters.includes(reporter), `the ${reporter} reporter must be active`)
    }
  })

  it("keeps the mutation command and the config in exact step: config delegates to npm run test:mutation", () => {
    assert.equal(config.commandRunner.command, "npm run test:mutation")
    assert.equal(
      pkg.scripts["test:mutation"],
      "node --test tests/zai-quota.test.mjs tests/unit-pool.test.mjs tests/unit-rotation.test.mjs tests/unit-body.test.mjs tests/unit-host.test.mjs tests/plugin.test.mjs tests/regression.test.mjs tests/unit-limits.test.mjs tests/unit-redact.test.mjs tests/redact-bounds.test.mjs",
    )
  })

  it("the mutation command runs the logic suites and prices out the process-spawning meta suites", () => {
    const command = pkg.scripts["test:mutation"]
    for (const meta of ["security-hooks", "key-leak", "repo-controls", "release-caller", "automerge-gate"]) {
      assert.ok(!command.includes(meta), `${meta} is a process-spawning meta suite - it must not run per mutant`)
    }
    for (const logic of ["unit-pool", "unit-rotation", "unit-body", "unit-host", "unit-limits", "unit-redact", "redact-bounds", "zai-quota", "plugin", "regression"]) {
      assert.ok(command.includes(logic), `the logic suite ${logic} must run per mutant`)
    }
  })

  it("declares @stryker-mutator/core as a devDependency (the kit workflow installs with npm ci)", () => {
    assert.match(pkg.devDependencies["@stryker-mutator/core"], /^\^10\./)
    assert.equal(pkg.scripts["mutation"], "stryker run", "the kit workflow's run step invokes npm run mutation - dropping the script must fail here, not only in CI")
  })

  it("mutates the shipped plugin surface: the entrypoint and the src modules, never the tests", () => {
    assert.deepEqual(config.mutate, ["index.js", "src/**/*.js"])
  })
})

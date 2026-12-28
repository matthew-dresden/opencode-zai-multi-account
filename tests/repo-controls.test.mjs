// Repository controls: CODEOWNERS, the pull request template's verdict gate, the
// README "Repository controls" section, the shape of the actionlint workflow,
// the verdict gate's required-checks input mirror (emitted checks minus the
// unattestable contexts plus the CodeQL default-setup Analyze (...) contexts),
// and the every-workflow uses: pin check.
//
// These are plain file assertions (no mocks): each test reads the real files in
// the working tree, so deleting or weakening a control fails here.
import { test, describe } from "node:test"
import assert from "node:assert/strict"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")

const codeownersPath = join(repoRoot, ".github/CODEOWNERS")
const templatePath = join(repoRoot, ".github/PULL_REQUEST_TEMPLATE.md")
const workflowPath = join(repoRoot, ".github/workflows/actionlint.yml")
const readmePath = join(repoRoot, "README.md")

/** The one account that owns every path in this repository. */
const owner = "@matthew-dresden"

/** Paths whose changes must always route to the owner through an explicit CODEOWNERS rule. */
const guardedPaths = [
  "/.github/",
  "/.gitleaks.toml",
  "/githooks/",
  "/scripts/security/",
  "/scripts/",
  "/ci/",
  "/package.json",
]

const fillInLabels = ["Head sha:", "CI run (exact head):", "Panel started:", "Judge session ids:"]
const judges = ["code", "test", "doc", "security", "changes-manifest"]

/** Every check name the workflows in this repository report on a pull request. */
const reportedChecks = [
  "pr-title",
  "lint",
  "build",
  "test",
  "license-check",
  "tarball-check",
  "version-immutability",
  "gitleaks full-history scan",
  "actionlint",
  "verdict-gate",
]

/** SHA-256 of the pinned actionlint v1.7.12 linux_amd64 release tarball. */
const actionlintSha256 = "8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8"

/** Parses CODEOWNERS into ordered { pattern, owners } rules, skipping blanks and comments. */
function parseCodeowners() {
  return readFileSync(codeownersPath, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"))
    .map((line) => {
      const [pattern = "", ...owners] = line.split(/\s+/)
      return { pattern, owners }
    })
}

/** Returns the body of the `## heading` section up to the next `## ` heading. */
function section(markdown, heading) {
  const lines = markdown.split("\n")
  const start = lines.findIndex((line) => line.trim() === `## ${heading}`)
  if (start === -1) return ""
  const end = lines.findIndex((line, index) => index > start && line.startsWith("## "))
  return lines.slice(start + 1, end === -1 ? undefined : end).join("\n")
}

/** Returns the checklist item (first line plus indented continuation lines) matching `opener`. */
function bullet(block, opener) {
  const lines = block.split("\n")
  const start = lines.findIndex((line) => opener.test(line))
  if (start === -1) return ""
  const end = lines.findIndex((line, index) => index > start && !/^\s+\S/.test(line))
  return lines.slice(start, end === -1 ? undefined : end).join("\n")
}

/** Normalizes a CODEOWNERS pattern to the repo-relative path it names. */
function repoRelative(pattern) {
  return pattern.replace(/^\//, "").replace(/\/$/, "")
}

/** Lines that are neither blank nor comments. */
function code(lines) {
  return lines.filter((line) => line.trim() !== "" && !line.trim().startsWith("#"))
}

/** Lines of the top-level `key:` block of a workflow, up to the next top-level key. */
function topLevelBlock(workflow, key) {
  const lines = workflow.split("\n")
  const start = lines.findIndex((line) => line.trimEnd() === `${key}:`)
  if (start === -1) return []
  const end = lines.findIndex((line, index) => index > start && /^[^\s#]/.test(line))
  return lines.slice(start + 1, end === -1 ? undefined : end)
}

/** Splits the `actionlint` job's steps into their raw text blocks. */
function jobSteps(workflow) {
  const jobBody = topLevelBlock(workflow, "jobs").join("\n")
  const stepsAt = jobBody.search(/^ {4}steps:\s*$/m)
  if (stepsAt === -1) return []
  return jobBody
    .slice(stepsAt)
    .split(/^ {6}- /m)
    .slice(1)
}

describe("CODEOWNERS routes every path, and the guarded baseline paths explicitly, to the owner", () => {
  test("the file exists", () => {
    assert.equal(existsSync(codeownersPath), true)
  })

  test("every rule has a pattern and at least one owner, and the only owner is the repository owner", () => {
    const rules = parseCodeowners()
    assert.ok(rules.length > 0)
    for (const rule of rules) {
      assert.ok(rule.owners.length > 0, `rule "${rule.pattern}" has no owner`)
      assert.deepEqual(
        rule.owners.filter((candidate) => candidate !== owner),
        [],
        `rule "${rule.pattern}" names an owner other than ${owner}`,
      )
    }
  })

  test("the default rule for * exists once and is the first rule, because the last match wins", () => {
    const rules = parseCodeowners()
    assert.equal(rules.filter((rule) => rule.pattern === "*").length, 1)
    assert.equal(rules[0]?.pattern, "*")
  })

  for (const guarded of guardedPaths) {
    test(`guarded path ${guarded} has an explicit rule`, () => {
      assert.ok(parseCodeowners().map((rule) => rule.pattern).includes(guarded))
    })
  }

  test("the comments say CODEOWNERS routes review requests and only blocks a merge when branch protection requires Code Owners review", () => {
    const text = readFileSync(codeownersPath, "utf8").replace(/\n# /g, " ")
    assert.match(text, /CODEOWNERS routes review requests to the owner/)
    assert.ok(text.includes("GitHub does not request a review from a pull request's own author"))
    assert.ok(text.includes('It blocks a merge only when "Require review from Code Owners" is enabled in branch protection'))
    assert.doesNotMatch(text, /this (file|change) (does not|doesn't) (change|make)/i)
  })

  test("every explicit rule names a path that exists in the repository", () => {
    const missing = parseCodeowners()
      .filter((rule) => rule.pattern !== "*")
      .filter((rule) => !existsSync(join(repoRoot, repoRelative(rule.pattern))))
      .map((rule) => rule.pattern)
    assert.deepEqual(missing, [])
  })
})

describe("pull request template carries the verdict gate", () => {
  /** Read per test, unconditionally, so a missing template fails with a clear ENOENT. */
  const readTemplate = () => readFileSync(templatePath, "utf8")
  const gate = () => section(readTemplate(), "Verdict gate")

  test("the file exists", () => {
    assert.equal(existsSync(templatePath), true)
  })

  for (const heading of ["## Summary", "## Verification", "## Changes manifest", "## Verdict gate"]) {
    test(`has the ${heading} section`, () => {
      assert.ok(readTemplate().includes(heading))
    })
  }

  for (const judge of judges) {
    test(`the stays-draft item of the Verdict gate names the ${judge} judge`, () => {
      const draftItem = bullet(gate(), /stays draft/i)
      assert.notEqual(draftItem, "")
      assert.match(draftItem, new RegExp(`(?<![\\w-])${judge}(?![\\w-])`, "i"))
    })
  }

  test("the stays-draft item says all five verdicts must cover the current head", () => {
    const draftItem = bullet(gate(), /stays draft/i)
    assert.match(draftItem, /stays draft until all five judge verdicts/i)
    assert.match(draftItem, /current head/i)
  })

  test("the Verdict gate states that any new commit voids prior verdicts", () => {
    const voidItem = bullet(gate(), /new commit voids/i)
    assert.notEqual(voidItem, "")
    assert.match(voidItem, /prior verdicts/i)
  })

  test("the Verdict gate states a merge needs a registered verdict-marker approval plus green required checks, never green CI alone", () => {
    const mergeItem = bullet(gate(), /verdict-marker approval/i)
    assert.notEqual(mergeItem, "")
    assert.match(mergeItem, /verdict-marker approval from an authorized actor/i)
    assert.match(mergeItem, /required checks/i)
    assert.match(mergeItem, /never green CI alone/i)
    assert.ok(
      mergeItem.includes("The registry of markers and authorized actors is declared by the repository owner outside this repository."),
    )
    assert.doesNotMatch(mergeItem, /declared verdict-marker registry/i)
  })

  for (const label of fillInLabels) {
    test(`the Verdict gate has the fill-in label ${label}`, () => {
      assert.ok(gate().includes(label))
    })
  }

  test("does not invent a marker syntax", () => {
    const template = readTemplate()
    assert.notEqual(template, "")
    assert.ok(!template.includes("<!--"))
  })
})

describe("README documents the repository controls without overstating them", () => {
  const readmeSection = () => section(readFileSync(readmePath, "utf8"), "Repository controls")

  test("has a Repository controls section", () => {
    assert.notEqual(readmeSection(), "")
  })

  for (const guarded of guardedPaths) {
    test(`lists the guarded path ${guarded}`, () => {
      assert.ok(readmeSection().includes(`\`${guarded.replace(/^\//, "")}\``))
    })
  }

  test("says CODEOWNERS blocks a merge only when branch protection requires code-owner review", () => {
    const text = readmeSection()
    assert.ok(text.includes("Require review from Code Owners"))
    assert.match(text, /branch protection/i)
  })

  test("does not claim the baseline can only change by reviewed pull request", () => {
    assert.notEqual(readmeSection(), "")
    assert.doesNotMatch(readmeSection(), /(may|can) only change by (a )?reviewed (pull request|PR)/i)
    assert.doesNotMatch(readmeSection(), /only change[s]? by (a )?reviewed (pull request|PR)/i)
  })

  test("names the full path of this test file", () => {
    assert.ok(readmeSection().includes("tests/repo-controls.test.mjs"))
  })

  test("states the verdict gate needs a verdict-marker approval, never green CI alone", () => {
    const text = readmeSection()
    assert.match(text, /verdict-marker approval from an authorized actor/i)
    assert.match(text, /never green CI alone/i)
  })

  test("makes no exhaustive claim about what branch protection enforces", () => {
    const text = readmeSection()
    assert.notEqual(text, "")
    assert.doesNotMatch(text, /enforces only/i)
    assert.doesNotMatch(text, /only enforces/i)
    assert.doesNotMatch(text, /enforces\s+(just|solely)/i)
  })

  test("says CODEOWNERS routes review requests and GitHub does not request a review from a PR's own author", () => {
    const text = readmeSection()
    assert.match(text, /CODEOWNERS routes review requests to the owner/)
    assert.ok(text.includes("GitHub does not request a review from a pull request's own author"))
    assert.match(text, /setting configured outside this repository's files/)
    assert.doesNotMatch(text, /this change (does not|doesn't) make/i)
  })

  for (const check of reportedChecks) {
    test(`names the reported check ${check}`, () => {
      assert.ok(readmeSection().includes(`\`${check}\``))
    })
  }

  test("says which checks are required, and whether a verdict approval is technically enforced, is configured in branch protection settings", () => {
    assert.ok(
      readmeSection().includes(
        "Which checks are required, and whether a verdict approval is technically enforced, is configured in the repository's branch protection settings, not by this repository's files.",
      ),
    )
  })
})

describe("every reported check name exists in a workflow", () => {
  const workflowDir = join(repoRoot, ".github/workflows")
  const jobNames = () => {
    const names = new Set()
    for (const file of ["ci.yml", "security.yml", "actionlint.yml", "verdict-gate.yml"]) {
      const text = readFileSync(join(workflowDir, file), "utf8")
      for (const line of topLevelBlock(text, "jobs")) {
        const job = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line)
        if (job) names.add(job[1])
        const explicit = /^ {4}name:\s*(.+?)\s*$/.exec(line)
        if (explicit) names.add(explicit[1])
      }
    }
    return names
  }

  for (const check of reportedChecks) {
    test(`${check} is a job id or job name in ci.yml, security.yml, or actionlint.yml`, () => {
      assert.ok(jobNames().has(check), `no workflow job reports "${check}"`)
    })
  }
})

describe("actionlint workflow reports on every pull request and runs a pinned, verified tool", () => {
  const readWorkflow = () => readFileSync(workflowPath, "utf8")

  test("the file exists and is named actionlint", () => {
    assert.equal(existsSync(workflowPath), true)
    assert.match(readWorkflow(), /^name: actionlint\s*$/m)
  })

  test("pull_request is bare: no paths, branches, or types filter, so the required check always reports", () => {
    const onBlock = topLevelBlock(readWorkflow(), "on")
    const at = onBlock.findIndex((line) => /^ {2}pull_request:\s*$/.test(line))
    assert.notEqual(at, -1, "pull_request trigger missing or not bare")
    const next = code(onBlock.slice(at + 1))[0] ?? ""
    assert.match(next, /^ {2}[a-z_]+:/, "pull_request must be followed by a sibling trigger, not a filter")
  })

  test("also runs on push to main and on workflow_dispatch", () => {
    const onText = topLevelBlock(readWorkflow(), "on").join("\n")
    assert.match(onText, /^ {2}push:\s*\n {4}branches: \[main\]\s*$/m)
    assert.match(onText, /^ {2}workflow_dispatch: \{\}\s*$/m)
  })

  test("never uses pull_request_target or workflow_run", () => {
    assert.doesNotMatch(readWorkflow(), /pull_request_target/)
    assert.doesNotMatch(readWorkflow(), /workflow_run/)
  })

  test("permissions are exactly contents: read, declared once at the top level", () => {
    const workflow = readWorkflow()
    assert.equal((workflow.match(/^\s*permissions:/gm) ?? []).length, 1)
    assert.deepEqual(
      code(topLevelBlock(workflow, "permissions")).map((line) => line.trim()),
      ["contents: read"],
    )
  })

  test("has exactly one job with id actionlint, with no name and no if", () => {
    const jobLines = topLevelBlock(readWorkflow(), "jobs")
    const ids = jobLines.map((line) => /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line)?.[1]).filter(Boolean)
    assert.deepEqual(ids, ["actionlint"])
    assert.equal(jobLines.filter((line) => /^ {4}(name|if):/.test(line)).length, 0)
  })

  test("runs on a GitHub-hosted ubuntu-latest runner", () => {
    const jobLines = topLevelBlock(readWorkflow(), "jobs")
    assert.ok(jobLines.some((line) => /^ {4}runs-on: ubuntu-latest\s*$/.test(line)))
  })

  test("every uses: is pinned to a 40-hex commit SHA", () => {
    const uses = readWorkflow()
      .split("\n")
      .filter((line) => /\buses:/.test(line) && !line.trim().startsWith("#"))
    assert.ok(uses.length > 0)
    for (const line of uses) {
      assert.match(line, /uses:\s*[\w./-]+@[0-9a-f]{40}(\s|$)/, `unpinned action: ${line.trim()}`)
    }
  })

  test("checkout does not persist credentials", () => {
    const checkout = jobSteps(readWorkflow()).find((step) => /uses: actions\/checkout@/.test(step))
    assert.ok(checkout, "checkout step missing")
    assert.match(checkout, /persist-credentials: false/)
  })

  test("the install step uses shell: bash with set -euo pipefail and verifies the pinned sha256 before extracting", () => {
    const install = jobSteps(readWorkflow()).find((step) => /ACTIONLINT_SHA256/.test(step) && /sha256sum/.test(step))
    assert.ok(install, "install step missing")
    assert.match(install, /shell: bash/)
    assert.match(install, /set -euo pipefail/)
    assert.ok(
      install.split("\n").some((line) => line.trim() === `ACTIONLINT_SHA256: ${actionlintSha256}`),
      "pinned digest missing from install step env",
    )
    assert.match(install, /ACTIONLINT_VERSION: 1\.7\.12/)
    const lines = install.split("\n").map((line) => line.trim())
    const verifyAt = lines.indexOf('echo "${ACTIONLINT_SHA256}  actionlint.tgz" | sha256sum -c -')
    assert.notEqual(verifyAt, -1, "sha256 verification line missing, or something is chained after it")
    const extractAt = lines.findIndex((line) => line.startsWith("tar "))
    assert.notEqual(extractAt, -1, "extraction step missing")
    assert.ok(verifyAt < extractAt, "digest must be verified before extraction")
  })

  test("the install step downloads from the actionlint releases and does not rely on a checksums file", () => {
    const install = jobSteps(readWorkflow()).find((step) => /sha256sum/.test(step))
    assert.ok(install)
    assert.match(install, /https:\/\/github\.com\/rhysd\/actionlint\/releases\/download\//)
    assert.doesNotMatch(install, /checksums/i)
  })

  test("the last step runs ./actionlint -color with shell: bash", () => {
    const steps = jobSteps(readWorkflow())
    const last = steps[steps.length - 1] ?? ""
    assert.match(last, /shell: bash/)
    assert.match(last, /run: \.\/actionlint -color\s*$/)
  })
})

const ciWorkflowPath = join(repoRoot, ".github/workflows/ci.yml")
const mainValidationPath = join(repoRoot, ".github/workflows/main-validation.yml")

/** Splits one named job's steps into raw text blocks, in order. */
function stepsOfJob(workflow, jobName) {
  const lines = topLevelBlock(workflow, "jobs")
  const start = lines.findIndex((line) => line.trimEnd() === `  ${jobName}:`)
  assert.notEqual(start, -1, `job ${jobName} missing`)
  const end = lines.findIndex((line, index) => index > start && /^ {2}[^\s#]/.test(line))
  const body = lines.slice(start + 1, end === -1 ? undefined : end).join("\n")
  const stepsAt = body.search(/^ {4}steps:\s*$/m)
  assert.notEqual(stepsAt, -1, `job ${jobName} has no steps`)
  return body
    .slice(stepsAt)
    .split(/^ {6}- /m)
    .slice(1)
}

/** A step's `run:` text with comment lines removed (comments before the next step trail the previous block). */
function runText(step) {
  return code(step.slice(step.search(/^\s+run:/m)).split("\n")).join("\n")
}

/** The step that installs gitleaks, or undefined. */
function gitleaksInstallStep(steps) {
  return steps.find((step) => /releases\/download\/[^\s]*gitleaks_/.test(step))
}

describe("main-validation installs the pinned, checksum-verified gitleaks before anything that runs npm pack", () => {
  const ciVersion = (() => {
    const install = gitleaksInstallStep(stepsOfJob(readFileSync(ciWorkflowPath, "utf8"), "build"))
    assert.ok(install, "ci.yml build job has no gitleaks install step to derive the pinned version from")
    const found = /gitleaks\/releases\/download\/v(\d+\.\d+\.\d+)\//.exec(install)
    assert.ok(found, "ci.yml gitleaks install step has no versioned release URL")
    return found[1]
  })()

  const steps = stepsOfJob(readFileSync(mainValidationPath, "utf8"), "validate")
  const install = gitleaksInstallStep(steps)

  test("the validate job has a gitleaks install step with shell: bash and set -euo pipefail", () => {
    assert.ok(install, "validate job has no gitleaks install step")
    assert.match(install, /shell: bash/)
    assert.match(install, /set -euo pipefail/)
  })

  test("the install step is pinned to the same gitleaks version as ci.yml, for tarball and checksums", () => {
    assert.ok(install, "validate job has no gitleaks install step")
    const versions = [...install.matchAll(/gitleaks\/releases\/download\/v([^/\s]+)\//g)].map((found) => found[1])
    assert.ok(versions.length >= 2, "expected both the tarball and the checksums file to be downloaded")
    assert.deepEqual(
      versions.filter((version) => version !== ciVersion),
      [],
      `every gitleaks download must be v${ciVersion}, the version ci.yml pins`,
    )
    assert.match(install, new RegExp(`gitleaks_${ciVersion.replaceAll(".", "\\.")}_checksums\\.txt`))
    assert.match(install, new RegExp(`gitleaks_${ciVersion.replaceAll(".", "\\.")}_linux_x64\\.tar\\.gz`))
  })

  test("the tarball is verified with the checksums file via sha256sum -c before it is extracted or installed", () => {
    assert.ok(install, "validate job has no gitleaks install step")
    const lines = install.split("\n").map((line) => line.trim())
    const verifyAt = lines.findIndex((line) => /checksums\.txt/.test(line) && /sha256sum -c -$/.test(line) && !/^curl/.test(line))
    assert.notEqual(verifyAt, -1, "no line verifies the checksums file with sha256sum -c -")
    const extractAt = lines.findIndex((line) => line.startsWith("tar "))
    const installAt = lines.findIndex((line) => /^sudo install .*\/usr\/local\/bin\/gitleaks$/.test(line))
    assert.notEqual(extractAt, -1, "extraction step missing")
    assert.notEqual(installAt, -1, "install into /usr/local/bin missing")
    assert.ok(verifyAt < extractAt, "checksum must be verified before extraction")
    assert.ok(extractAt < installAt, "extraction must come before install")
  })

  test("the install step comes before every step that runs npm pack or check-tarball", () => {
    assert.ok(install, "validate job has no gitleaks install step")
    const installAt = steps.indexOf(install)
    const packers = steps
      .map((step, index) => ({ step, index }))
      .filter(({ step }) => /^\s+run:/m.test(step) && /(npm pack|check-tarball)/.test(runText(step)))
    assert.ok(packers.length >= 2, "expected the npm pack step and the check-tarball step to be found")
    for (const { index, step } of packers) {
      assert.ok(installAt < index, `gitleaks install must precede: ${step.split("\n")[0]}`)
    }
  })
})

describe("the verdict gate's required-checks input is the emitted checks minus the documented exclusions plus the CodeQL default-setup Analyze (...) contexts", () => {
  test("the gate requires exactly the emitted checks minus the documented exclusions plus the CodeQL default-setup Analyze (...) contexts", () => {
    const text = readFileSync(join(repoRoot, ".github/workflows/verdict-gate.yml"), "utf8")
    const match = /^ *required-checks: "([^"]+)"/m.exec(text)
    assert.ok(match, "verdict-gate.yml carries a quoted required-checks input")
    const gate = match[1].split(",").map((name) => name.trim()).filter((name) => name !== "")
    // The gate cannot attest itself (its own run is in flight while it runs);
    // version-immutability is skipped by design for release-bot PRs, so no
    // verdict could attest it there. The release emission (AzDO #3249) acts
    // only on a closed+merged Dependabot pull request, so it is skipped on
    // every open pull request - and the gate refuses every conclusion but
    // success, so a skipped conclusion must never be required. The
    // Analyze (...) contexts are platform-emitted and declared in the
    // constant below.
    const exclusions = new Set(["version-immutability", "verdict-gate", "emit-release-dispatch"])
    // CodeQL default setup emits these check runs from the platform's
    // configuration, not from a workflow file; main's branch protection
    // requires them, so the gate's verdict must attest them too. The CodeQL
    // summary check stays out: it concludes neutral on some release-bot pull
    // requests, and the gate action refuses every conclusion but success.
    const codeqlRequiredChecks = ["Analyze (actions)", "Analyze (javascript-typescript)", "Analyze (python)"]
    const expected = [...reportedChecks.filter((check) => !exclusions.has(check)), ...codeqlRequiredChecks].sort()
    assert.deepEqual([...gate].sort(), expected)
  })

  test("the gate does not list the contexts it cannot attest by construction (itself, version-immutability, CodeQL)", () => {
    const text = readFileSync(join(repoRoot, ".github/workflows/verdict-gate.yml"), "utf8")
    const match = /^ *required-checks: "([^"]+)"/m.exec(text)
    assert.ok(match, "verdict-gate.yml carries a quoted required-checks input")
    const gate = match[1].split(",").map((name) => name.trim()).filter((name) => name !== "")
    for (const name of ["verdict-gate", "version-immutability", "CodeQL"]) {
      assert.ok(!gate.includes(name), `the gate must not list ${name}`)
    }
  })

  test("the gate never skips: sole pull_request trigger with the push types plus labeled, no issue_comment re-run, no job-level if", () => {
    const text = readFileSync(join(repoRoot, ".github/workflows/verdict-gate.yml"), "utf8")
    const onLines = topLevelBlock(text, "on")
    assert.match(onLines.join("\n"), /^ {2}pull_request:\n {4}types: \[opened, synchronize, reopened, labeled\]$/m, "the sole pull_request trigger with the labeled green-flip type is missing")
    assert.equal(onLines.filter((line) => /^ {2}[a-z_]+:/.test(line)).length, 1, "pull_request is the only trigger - the privileged issue_comment re-run is retired by the trigger redesign")
    assert.doesNotMatch(code(onLines).join("\n"), /pull_request_target/, "pull_request_target is platform-blocked and must not be a live trigger")
    assert.doesNotMatch(text, /^ {4}if:/m, "the gate never skips: a job-level if would report Success while skipped")
  })

  test("the gate job grants exactly the composite's API reads, declared at the job level", () => {
    const text = readFileSync(join(repoRoot, ".github/workflows/verdict-gate.yml"), "utf8")
    assert.doesNotMatch(text, /^permissions:/m, "permissions must be declared once, on the job, not at the workflow level")
    const lines = text.split("\n")
    const start = lines.findIndex((line) => /^ {4}permissions:\s*$/.test(line))
    assert.notEqual(start, -1, "the job-level permissions block is missing")
    const end = lines.findIndex((line, index) => index > start && line.trim() !== "" && !/^ {6}/.test(line))
    const block = code(lines.slice(start, end === -1 ? undefined : end)).map((line) => line.trim())
    assert.deepEqual(
      block,
      ["permissions:", "contents: read", "pull-requests: read", "checks: read"],
      "the job must grant exactly contents: read, pull-requests: read, checks: read - no fourth permission, nothing removed",
    )
  })
})

/** Every workflow file name under .github/workflows ending in .yml or .yaml, sorted. */
function workflowFiles() {
  return readdirSync(join(repoRoot, ".github/workflows"))
    .filter((name) => /\.ya?ml$/.test(name))
    .sort()
}

/** Reads one workflow file under .github/workflows. */
function readWorkflowFile(file) {
  return readFileSync(join(repoRoot, ".github/workflows", file), "utf8")
}

describe("every workflow action is pinned to a commit SHA (AzDO #3114)", () => {
  const PINNED_USES = /^\s*(?:- )?uses:\s*[\w./-]+@[0-9a-f]{40}\s+#\s+\S/
  const USES_KEY = /(?:^|[{,\s])["']?uses["']?\s*:/
  const TAG_REF = /[\w.-]+\/[\w./-]+@(?:v\d[\w.-]*|main|master)\b/

  test("every uses: in every .yml and .yaml workflow is a block-style <action>@<40-hex sha> followed by a trailing comment, and no tag-form action reference remains", () => {
    const offenders = []
    let examined = 0
    for (const file of workflowFiles()) {
      readWorkflowFile(file).split("\n").forEach((line, index) => {
        if (line.trimStart().startsWith("#")) return
        const code = line.replace(/\s+#.*$/, "")
        if (USES_KEY.test(code)) {
          examined += 1
          if (!PINNED_USES.test(line)) offenders.push(`${file}:${index + 1}: ${line.trim()}`)
        }
        if (TAG_REF.test(code)) offenders.push(`${file}:${index + 1}: tag-form action reference: ${line.trim()}`)
      })
    }
    assert.ok(examined > 0, "no uses: lines found under .github/workflows")
    assert.deepEqual(offenders, [])
  })
})

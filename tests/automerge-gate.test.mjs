/**
 * Automerge verdict-gate tests: scripts/automerge-gate.mjs refuses a
 * stale-head verdict marker and accepts a current-head one, the Automerge
 * workflow carries the hardened arming flow, and the Dependabot plane rides
 * pull_request (not the platform-blocked pull_request_target) behind the
 * dependabot no-op gate.
 *
 * The module is exercised through an injected fetch seam (no network, no
 * sleeps): a fake api.github.com answers the pull-request read and the
 * comment pages from fixtures. The workflow assertions read the committed
 * workflow files, so a softened gate fails here with a clear message.
 *
 * Covered behaviors:
 *   (a) accepts a marker comment carrying the marker string and the current head
 *   (b) refuses a marker recorded against a superseded head (marker-head-mismatch)
 *   (c) refuses an absent marker and names undeclared writers (no-verdict-marker)
 *   (d) the writer's LATEST marker comment wins, so an older marker never
 *       satisfies a newer head
 *   (e) closed/merged/draft pull requests are typed pr-state refusals
 *   (f) empty marker/writer/token and a non-numeric PR number are typed inputs refusals
 *   (g) the token is never echoed in any refusal
 *   (h) comment pagination walks short pages and refuses at the page cap
 *   (i) API failures are typed api refusals
 *   (j) Automerge workflow shape: triggers, gate env (marker constant, writer
 *       variable), disarm on refusal, unchanged --auto --squash enablement
 *   (k) Dependabot Auto-merge workflow shape: pull_request trigger, dependabot
 *       actor/branch no-op gate, draft refusal, raised permissions, --auto
 *   (l) the disarm step delivers the mutation through gh's typed field: gh's
 *       raw-field form (-f) passes "@-" verbatim and the API parse-errors it
 */

import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
import { describe, test } from "node:test"

import { AutomergeGateError, findVerdictMarker, runAutomergeGate } from "../scripts/automerge-gate.mjs"
import { rejectionOf } from "./helpers/rejection.mjs"

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const automergeWorkflowPath = join(repoRoot, ".github/workflows/automerge.yml")
const dependabotWorkflowPath = join(repoRoot, ".github/workflows/dependabot-auto-merge.yml")

const MARKER = "VERDICT-PANEL: APPROVED"
const WRITER = "judge-panel[bot]"
const TOKEN = "AMG_TOKEN_VALUE_NEVER_ECHO_9f41"
const HEAD = "d55e3ce1a2b3c4d5e6f708192a3b4c5d6e7f8091"
const OLD_HEAD = "2b29861f0e1d2c3b4a5968778695a4b3c2d1e0f0"
const PR_NUMBER = 7

/** A comment fixture: `user.login` plus the raw body. */
const comment = (login, body) => ({ user: { login }, body })

/** The pull-request fixture the fake API answers for /pulls/7. */
const pullFixture = (overrides = {}) => ({
  number: PR_NUMBER,
  state: "open",
  merged_at: null,
  draft: false,
  node_id: "PR_kwDOfakeNodeId",
  head: { sha: HEAD },
  ...overrides,
})

/** A JSON response object shaped like the fetch Response the module consumes. */
const jsonResponse = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
})

/** A non-JSON response object: `json()` rejects like a corrupted body would. */
const brokenJsonResponse = (status) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => {
    throw new SyntaxError("Unexpected token in JSON")
  },
})

/**
 * A fake fetch over a fixture repository: the pull request and the comment
 * pages (indexed from page 1) are the only answered routes; every other path
 * answers 404, and every `failPath` answers 403 like a permission problem.
 */
const makeFetch = ({
  pull = pullFixture(),
  commentPages = [],
  failPaths = [],
  rawResponses = {},
} = {}) => {
  const calls = []
  const fetchImpl = async (url) => {
    const urlText = String(url)
    calls.push(urlText)
    const path = urlText.replace(/^https:\/\/api\.github\.com\/repos\/owner\/repo/, "")
    if (rawResponses[path] !== undefined) return rawResponses[path]
    if (failPaths.includes(path)) return jsonResponse(403, { message: "Forbidden" })
    if (path === `/pulls/${PR_NUMBER}`) return jsonResponse(200, pull)
    if (path.startsWith(`/issues/${PR_NUMBER}/comments`)) {
      const page = Number(new URL(urlText).searchParams.get("page") ?? "1")
      return jsonResponse(200, commentPages[page - 1] ?? [])
    }
    return jsonResponse(404, { message: "Not Found" })
  }
  return { calls, fetchImpl }
}

const runGate = async (fixtures = {}, overrides = {}) => {
  const { fetchImpl } = makeFetch(fixtures)
  return runAutomergeGate({
    repo: "owner/repo",
    pr: PR_NUMBER,
    marker: MARKER,
    writer: WRITER,
    token: TOKEN,
    fetchImpl,
    ...overrides,
  })
}

/** The error a gate run rejects with, failing the test when it resolves. */
const gateRejection = async (fixtures, overrides) => {
  const error = await rejectionOf(runGate(fixtures, overrides))
  assert.ok(error instanceof AutomergeGateError, `expected a typed AutomergeGateError, got: ${error}`)
  return error
}

/** Workflow text with comment lines stripped, so assertions cannot pass on a comment. */
const workflowCode = (path) =>
  readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => !line.trim().startsWith("#"))
    .join("\n")

describe("findVerdictMarker picks the declared writer's LATEST marker comment", () => {
  test("returns the last matching comment by the writer and skips every other login", () => {
    const comments = [
      comment(WRITER, `${MARKER} old`),
      comment("someone-else", `${MARKER} decoy`),
      comment(WRITER, `${MARKER} newest`),
    ]
    assert.deepEqual(findVerdictMarker(comments, MARKER, WRITER), { body: `${MARKER} newest`, isFromWriter: true })
  })

  test("returns null when the writer posted no marker", () => {
    assert.equal(findVerdictMarker([comment("someone-else", MARKER)], MARKER, WRITER), null)
    assert.equal(findVerdictMarker([], MARKER, WRITER), null)
  })
})

describe("runAutomergeGate accepts a current-head verdict", () => {
  test("passes when the writer's marker carries the marker string and the current head", async () => {
    const result = await runGate({
      commentPages: [[comment(WRITER, `${MARKER}\nHead sha: ${HEAD}`)]],
    })
    assert.equal(result.head, HEAD)
    assert.equal(result.attestedSha, HEAD)
  })

  test("reads the pull request and the comments through the API", async () => {
    const { calls, fetchImpl } = makeFetch({ commentPages: [[comment(WRITER, `${MARKER} ${HEAD}`)]] })
    await runAutomergeGate({ repo: "owner/repo", pr: PR_NUMBER, marker: MARKER, writer: WRITER, token: TOKEN, fetchImpl })
    assert.ok(calls.some((call) => call.endsWith(`/pulls/${PR_NUMBER}`)), `no pull-request read in ${calls}`)
    assert.ok(calls.some((call) => call.includes(`/issues/${PR_NUMBER}/comments`)), `no comment read in ${calls}`)
  })

  test("walks comment pages until a short page", async () => {
    const page = (n) => Array.from({ length: n }, (_unused, index) => comment(`user-${index}`, "not a marker"))
    const pages = [page(100), page(100), [comment(WRITER, `${MARKER} ${HEAD}`)]]
    const result = await runGate({ commentPages: pages })
    assert.equal(result.head, HEAD)
  })

  test("prefers the latest marker when an earlier one attests an older head", async () => {
    const fillers = Array.from({ length: 100 }, (_unused, index) => comment(`user-${index}`, "not a marker"))
    const pages = [
      [...fillers, comment(WRITER, `${MARKER} ${OLD_HEAD}`)],
      [comment(WRITER, `${MARKER} ${HEAD}`)],
    ]
    const result = await runGate({ commentPages: pages })
    assert.equal(result.attestedSha, HEAD)
  })
})

describe("runAutomergeGate refuses a stale-head verdict (the superseded-head finding)", () => {
  test("refuses with marker-head-mismatch when the marker attests a head that is not current", async () => {
    const error = await gateRejection({
      commentPages: [[comment(WRITER, `${MARKER}\nHead sha: ${OLD_HEAD}`)]],
    })
    assert.equal(error.component, "marker-head-mismatch")
    assert.match(error.message, /not the current head/)
    assert.match(error.message, /remediation=/)
    assert.match(error.message, new RegExp(OLD_HEAD.slice(0, 12)))
  })

  test("refuses when the marker body carries no 40-hex sha at all", async () => {
    const error = await gateRejection({
      commentPages: [[comment(WRITER, `${MARKER} (short sha only: ${HEAD.slice(0, 12)})`)]],
    })
    assert.equal(error.component, "marker-head-mismatch")
  })

  test("refuses when the newest marker attests an old head, even though an older one was current", async () => {
    const fillers = Array.from({ length: 100 }, (_unused, index) => comment(`user-${index}`, "not a marker"))
    const pages = [
      [...fillers, comment(WRITER, `${MARKER} ${HEAD}`)],
      [comment(WRITER, `${MARKER} ${OLD_HEAD}`)],
    ]
    const error = await gateRejection({ commentPages: pages })
    assert.equal(error.component, "marker-head-mismatch")
  })
})

describe("runAutomergeGate refuses an absent verdict", () => {
  test("refuses with no-verdict-marker when the writer posted nothing", async () => {
    const error = await gateRejection({
      commentPages: [[comment("someone-else", `${MARKER} ${HEAD}`)]],
    })
    assert.equal(error.component, "no-verdict-marker")
    assert.match(error.message, /someone-else/)
    assert.match(error.message, /do not count/)
  })

  test("refuses with no-verdict-marker when there are no comments at all", async () => {
    const error = await gateRejection({ commentPages: [[]] })
    assert.equal(error.component, "no-verdict-marker")
  })
})

describe("runAutomergeGate refuses pull requests that are past or not at the gate", () => {
  test("refuses a closed pull request", async () => {
    const error = await gateRejection({ pull: pullFixture({ state: "closed" }) })
    assert.equal(error.component, "pr-state")
  })

  test("refuses a merged pull request", async () => {
    const error = await gateRejection({ pull: pullFixture({ state: "closed", merged_at: "2026-12-13T00:52:11Z" }) })
    assert.equal(error.component, "pr-state")
  })

  test("refuses a draft pull request", async () => {
    const error = await gateRejection({ pull: pullFixture({ draft: true }) })
    assert.equal(error.component, "pr-state")
  })
})

describe("runAutomergeGate validates its inputs with typed refusals", () => {
  const fixtures = { commentPages: [[comment(WRITER, `${MARKER} ${HEAD}`)]] }

  const refusesInputs = async (overrides, needle) => {
    const error = await gateRejection(fixtures, overrides)
    assert.equal(error.component, "inputs", `expected inputs refusal, got: ${error.message}`)
    assert.match(error.message, new RegExp(needle))
  }

  test("refuses an empty marker", () => refusesInputs({ marker: "" }, /marker/))
  test("refuses an empty writer (the undeclared registry fails closed)", () => refusesInputs({ writer: "" }, /writer/))
  test("refuses an empty token", () => refusesInputs({ token: "" }, /token/))
  test("refuses a non-numeric pull request number", () => refusesInputs({ pr: "seven" }, /number/))
  test("refuses an empty repository", () => refusesInputs({ repo: "" }, /repo/))
})

describe("runAutomergeGate never echoes the token", () => {
  test("the stale-head refusal carries no token", async () => {
    const error = await gateRejection({
      commentPages: [[comment(WRITER, `${MARKER} ${OLD_HEAD}`)]],
    })
    assert.ok(!error.message.includes(TOKEN))
  })

  test("an API failure refusal carries no token", async () => {
    const error = await gateRejection({ failPaths: [`/pulls/${PR_NUMBER}`] })
    assert.equal(error.component, "api")
    assert.ok(!error.message.includes(TOKEN))
  })
})

describe("runAutomergeGate surfaces API failures as typed api refusals", () => {
  test("a failing pull-request read is a typed api refusal naming the status", async () => {
    const error = await gateRejection({ failPaths: [`/pulls/${PR_NUMBER}`] })
    assert.equal(error.component, "api")
    assert.match(error.message, /403/)
  })

  test("an unparseable body is a typed api refusal", async () => {
    const error = await gateRejection({
      rawResponses: { [`/pulls/${PR_NUMBER}`]: brokenJsonResponse(200) },
    })
    assert.equal(error.component, "api")
    assert.match(error.message, /unparseable/)
  })

  test("a comment walk that never reaches a short page refuses at the page cap", async () => {
    const fullPage = () => Array.from({ length: 100 }, (_unused, index) => comment(`user-${index}`, "not a marker"))
    const pages = Array.from({ length: 60 }, () => fullPage())
    const error = await gateRejection({ commentPages: pages })
    assert.equal(error.component, "api")
    assert.match(error.message, /cap/)
  })

  test("a comment page that is not a list is a typed api refusal", async () => {
    const error = await gateRejection({
      rawResponses: { [`/issues/${PR_NUMBER}/comments?per_page=100&page=1`]: jsonResponse(200, { not: "a list" }) },
    })
    assert.equal(error.component, "api")
    assert.match(error.message, /not a list/)
  })
})

describe("the Automerge workflow carries the hardened arming flow", () => {
  const code = () => workflowCode(automergeWorkflowPath)

  test("the workflow file exists", () => {
    assert.notEqual(code(), "")
  })

  test("never uses pull_request_target or workflow_run", () => {
    assert.doesNotMatch(code(), /pull_request_target|workflow_run/)
  })

  test("keeps the pull_request types and adds issue_comment created/edited", () => {
    const text = code()
    assert.match(text, /^ {2}pull_request:\n {4}types: \[opened, reopened, ready_for_review, synchronize\]$/m)
    assert.match(text, /^ {2}issue_comment:\n {4}types: \[created, edited\]$/m)
  })

  test("groups runs per pull request number with cancel-in-progress", () => {
    const text = code()
    assert.match(text, /^ {2}group: automerge-\$\{\{ github\.event\.pull_request\.number \|\| github\.event\.issue\.number \}\}$/m)
    assert.match(text, /^ {2}cancel-in-progress: true$/m)
  })

  test("checks out without persisting credentials", () => {
    const text = code()
    assert.match(text, /uses: actions\/checkout@/)
    assert.match(text, /persist-credentials: false/)
  })

  test("the gate step runs the committed gate script with the marker constant and the writer variable", () => {
    const text = code()
    assert.match(text, /AMG_MARKER: "VERDICT-PANEL: APPROVED"/)
    assert.match(text, /AMG_WRITER: \$\{\{ vars\.RELEASE_JUDGE_BOT_LOGIN \}\}/)
    assert.match(text, /run: node scripts\/automerge-gate\.mjs/)
    assert.match(text, /steps\.state\.outputs\.eligible == 'true'/)
  })

  test("the enablement is gated on the verdict passing and stays --auto --squash", () => {
    const text = code()
    assert.match(text, /gh pr merge --auto --squash/)
    assert.match(text, /steps\.gate\.outputs\.gate == 'pass'/)
    assert.match(text, /steps\.state\.outputs\.already_enabled == 'false'/)
  })

  test("a refusal disarms an armed auto-merge via disablePullRequestAutoMerge", () => {
    const text = code()
    assert.match(text, /disablePullRequestAutoMerge/)
    assert.match(text, /failure\(\)/)
    assert.match(text, /steps\.state\.outputs\.already_enabled == 'true'/)
  })

  // gh's flag contract: -f/--raw-field passes a value verbatim, while
  // -F/--field expands @- (stdin) and @file. The disarm step feeds the
  // mutation through a heredoc, so the raw-field form sends the literal "@-"
  // as the GraphQL query and the API answers with a parse error - the
  // mutation never leaves the runner, and an armed pull request stays armed.
  // The stub below reimplements that contract plus the endpoint's parse of
  // the delivered query, so the behavioral test fails on the raw-field form
  // and passes once the step rides the typed field.

  /** A stub gh (CommonJS, extensionless): models gh's field contract, then the GraphQL endpoint's parse of the delivered query, logging what the API would receive. */
  const STUB_GH = `#!/usr/bin/env node
// Test stub: models gh's raw-field (-f: value verbatim) vs typed-field
// (-F: @- reads stdin, @file reads a file) contract, then the GraphQL
// endpoint's parse of the delivered query field. STUB_API_LOG records what
// the API would actually receive.
const fs = require("node:fs")

const argv = process.argv.slice(2)
const fields = {}
const usage = []
for (let index = 0; index < argv.length; index++) {
  const flag = argv[index]
  if (flag === "-f" || flag === "-F" || flag === "--raw-field" || flag === "--field") {
    const pair = argv[index + 1] === undefined ? "" : argv[index + 1]
    index += 1
    const eq = pair.indexOf("=")
    const key = eq === -1 ? pair : pair.slice(0, eq)
    let value = eq === -1 ? "" : pair.slice(eq + 1)
    if ((flag === "-F" || flag === "--field") && value.startsWith("@")) {
      const source = value.slice(1)
      value = source === "-" ? fs.readFileSync(0, "utf8") : fs.readFileSync(source, "utf8")
    }
    fields[key] = value
    usage.push(flag)
  } else {
    usage.push(flag)
  }
}

const query = fields.query === undefined ? "" : fields.query
const id = fields.id === undefined ? "" : fields.id
const log = (delivered, reason) => {
  fs.appendFileSync(
    process.env.STUB_API_LOG,
    JSON.stringify({
      delivered,
      reason,
      usage: usage.join(" "),
      query_first_line: query.split("\\n")[0],
      id,
    }) + "\\n",
  )
}

if (!query.startsWith("mutation")) {
  process.stderr.write('gh: Expected one of SCHEMA, SCALAR, TYPE, ENUM, INPUT, UNION, INTERFACE, actual: DIR_SIGN ("@") at [1, 1]\\n')
  log(false, "the delivered query is not GraphQL")
  process.exit(1)
}
if (!query.includes("disablePullRequestAutoMerge")) {
  process.stderr.write("gh: the delivered query is not the disarm mutation\\n")
  log(false, "wrong mutation")
  process.exit(1)
}
if (id === "") {
  process.stderr.write("gh: the disarm mutation carries no id field\\n")
  log(false, "missing id")
  process.exit(1)
}
log(true, "delivered")
process.stdout.write('{"data":{"disablePullRequestAutoMerge":{"clientMutationId":null}}}\\n')
`

  /** Every `run: |` block in the workflow, dedented to shell text. */
  const runBlocks = () => {
    const lines = workflowCode(automergeWorkflowPath).split("\n")
    const blocks = []
    for (let index = 0; index < lines.length; index++) {
      if (lines[index].trim() !== "run: |") continue
      const indent = lines[index].indexOf("run") + 2
      const block = []
      let cursor = index + 1
      while (
        cursor < lines.length &&
        (lines[cursor].trim() === "" || lines[cursor].startsWith(" ".repeat(indent)))
      ) {
        block.push(lines[cursor].trim() === "" ? "" : lines[cursor].slice(indent))
        cursor++
      }
      blocks.push(block.join("\n"))
      index = cursor - 1
    }
    return blocks
  }

  /** The disarm step's shell command: the run block carrying the mutation. */
  const disarmCommand = () => {
    const block = runBlocks().find((text) => text.includes("disablePullRequestAutoMerge"))
    if (block === undefined) {
      return assert.fail("no disarm run block found in the Automerge workflow")
    }
    return block
  }

  test("the disarm command, run through a stub gh, delivers the mutation to the API", () => {
    const command = disarmCommand()
    const scratch = mkdtempSync(join(tmpdir(), "automerge-gate-gh-stub-"))
    try {
      const binDir = join(scratch, "bin")
      mkdirSync(binDir, { recursive: true })
      writeFileSync(join(binDir, "gh"), STUB_GH, { mode: 0o755 })
      const apiLog = join(scratch, "api.log")
      const result = spawnSync("bash", ["-c", command], {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH}`,
          GH_TOKEN: TOKEN,
          PR_NODE_ID: "PR_kwDOfakeNodeId",
          STUB_API_LOG: apiLog,
        },
      })
      assert.equal(result.status, 0, `the disarm command exited ${result.status}: ${result.stderr}`)
      const events = readFileSync(apiLog, "utf8").trim().split("\n").map((line) => JSON.parse(line))
      const delivered = events[events.length - 1]
      assert.equal(delivered.delivered, true, `the API never received the mutation: ${JSON.stringify(events)}`)
      assert.match(delivered.query_first_line, /^mutation\(\$id:ID!\)\{disablePullRequestAutoMerge/)
      assert.equal(delivered.id, "PR_kwDOfakeNodeId")
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  })

  test("the heredoc mutation rides gh's typed field, never the raw field", () => {
    const command = disarmCommand()
    assert.match(command, /gh api graphql -F query=@- -f id="\$PR_NODE_ID" <<'MUTATION'/)
    assert.doesNotMatch(command, /-f query=@-/)
  })

  test("eligibility is decided from the pull request state, not the event alone", () => {
    const text = code()
    assert.match(text, /--json state,isDraft,autoMergeRequest,id/)
    assert.match(text, /\(\.state == "OPEN"\) and \(\.isDraft == false\)/)
  })
})

describe("the Dependabot Auto-merge workflow rides pull_request behind the dependabot gate", () => {
  const code = () => workflowCode(dependabotWorkflowPath)

  test("the workflow file exists", () => {
    assert.notEqual(code(), "")
  })

  test("never uses pull_request_target (platform-blocked for public repos since 2026-12-02)", () => {
    assert.doesNotMatch(code(), /pull_request_target/)
  })

  test("triggers on pull_request with the original types plus closed (the post-merge release emission, AzDO #3249)", () => {
    assert.match(code(), /^ {2}pull_request:\n {4}types: \[opened, reopened, ready_for_review, synchronize, closed\]$/m)
  })

  test("is a no-op unless the pull request's author is dependabot[bot] (unforgeable author identity)", () => {
    const text = code()
    assert.match(text, /github\.event\.pull_request\.user\.login == 'dependabot\[bot\]'/)
    assert.doesNotMatch(text, /startsWith\(github\.event\.pull_request\.head\.ref/, "a head-branch-name clause is forgeable by naming any branch dependabot/**")
  })

  test("still refuses drafts", () => {
    assert.match(code(), /github\.event\.pull_request\.draft == false/)
  })

  test("raises the Dependabot read-only token through the permissions block", () => {
    const text = code()
    assert.match(text, /^permissions:\n {2}contents: write\n {2}pull-requests: write\n(?=\S|\n|$)/m)
  })

  test("the merge command stays --auto --squash with branch deletion", () => {
    assert.match(code(), /gh pr merge --auto --squash --delete-branch/)
  })
})

// automerge-gate.mjs - the arming-point verdict gate of the Automerge
// workflow: a pull request's auto-merge is enabled only when a registered
// verdict marker comment on the pull request, authored by the ONE declared
// writer, attests the pull request's CURRENT head sha. Green CI alone never
// arms a merge. On absence or a stale head the gate refuses with one typed
// line and exits 1; the workflow then disarms an armed auto-merge - a
// refused verdict no longer keeps the merge armed, and the durable
// merge-time backstop is branch protection's required verdict-gate check
// once armed. The process finding this fixes is recorded on AzDO #2982 (an
// automerge completed a merge acting on a verdict recorded against a
// superseded head).
//
// The marker contract (what the declared writer posts): a comment whose body
// contains the registered marker string and the full 40-hex head sha the
// verdict attests, anywhere in the body (prose around both is fine). The
// writer's LATEST marker comment wins, so a re-reviewed head gets a fresh
// marker and an older one never satisfies a newer head. A marker posted by
// any other login is not a verdict; it only feeds the refusal's diagnostic.
//
// The registry is declared by the repository owner outside this repository's
// files: the registered marker string is the workflow's AMG_MARKER constant
// (VERDICT-PANEL: APPROVED), and the declared writer arrives through the
// RELEASE_JUDGE_BOT_LOGIN repository variable. Fail-closed: an undeclared
// writer is an empty writer, and an empty writer refuses every arming.
//
// Check-greenness at merge time stays with branch protection's required
// checks (and the release kit's verdict-gate check, AzDO #2979); this gate
// does not re-verify checks - the workflow enables --auto --squash, and a red
// pull request stays open.
//
// The GitHub API is an injectable fetch seam (default: global fetch, node >=
// 20). The comment walk uses plain pagination: stop at a short or empty page,
// typed refusal at the page cap. Typed errors follow the house format
// "automerge-gate <component>: <problem>; input=<safe input>; remediation=<remediation>"
// - the input segment carries only safe values (the PR number, logins, sha
// prefixes, the API path); the token is never echoed. Components: inputs,
// api, pr-state, no-verdict-marker, marker-head-mismatch.
//
// Usage (the workflow step passes the inputs through its own env, never
// through a workflow expression in the script text):
//   AMG_REPO=o/r AMG_PR_NUMBER=7 AMG_MARKER=... AMG_WRITER=... AMG_TOKEN=... \
//   node scripts/automerge-gate.mjs
// Exit 0 (green) writes gate=pass and the attested head to GITHUB_OUTPUT;
// exit 1 is the typed refusal.

import { pathToFileURL } from "node:url"

const API_ROOT = "https://api.github.com"
const SHA_PATTERN = /^[0-9a-f]{40}$/
const PAGE_SIZE = 100
const PAGE_CAP = 50

// Typed error: names the component, a SAFE input (never the token), and the
// remediation.
export class AutomergeGateError extends Error {
  constructor(component, problem, input, remediation) {
    super(`automerge-gate ${component}: ${problem}; input=${input}; remediation=${remediation}`)
    this.name = "AutomergeGateError"
    this.component = component
  }
}

// findVerdictMarker - the LAST comment authored by `writer` whose body
// contains `marker`; null when the writer posted none. Comments by any
// other login are never returned.
export function findVerdictMarker(comments, marker, writer) {
  let found = null
  for (const comment of comments ?? []) {
    if (comment?.user?.login !== writer) continue
    if (typeof comment.body !== "string" || !comment.body.includes(marker)) continue
    found = { body: comment.body, isFromWriter: true }
  }
  return found
}

const shaMentions = (body) => {
  const matches = String(body ?? "").match(/[0-9a-f]{40}/g)
  return matches ?? []
}

// walkComments - the flat comment list of the pull request: plain pagination
// over /issues/{pr}/comments, stopping at a short or empty page, typed
// refusal when PAGE_CAP full pages still do not end the list.
async function walkComments({ get, pr }) {
  const comments = []
  for (let page = 1; page <= PAGE_CAP; page += 1) {
    const body = await get(`/issues/${pr}/comments?per_page=${PAGE_SIZE}&page=${page}`, "comment")
    if (!Array.isArray(body)) {
      throw new AutomergeGateError(
        "api",
        "the comment page is not a list",
        `/issues/${pr}/comments?page=${page}`,
        "check the repository and the pull request number, then re-run",
      )
    }
    comments.push(...body)
    if (body.length < PAGE_SIZE) return comments
  }
  throw new AutomergeGateError(
    "api",
    `the comment walk hit the ${PAGE_CAP}-page cap without reaching a short page`,
    `/issues/${pr}/comments`,
    "check the pull request for runaway comment volume, then re-run",
  )
}

// runAutomergeGate - the gate. Returns { head, attestedSha }; every violation
// is a typed AutomergeGateError thrown before any pass.
export async function runAutomergeGate({ repo, pr, marker, writer, token, fetchImpl = globalThis.fetch }) {
  if (typeof fetchImpl !== "function") {
    throw new AutomergeGateError("api", "no fetch implementation is available", String(repo), "run on node >= 20 (global fetch) or inject fetchImpl for tests")
  }
  if (typeof repo !== "string" || repo.trim() === "") {
    throw new AutomergeGateError("inputs", "the repository is empty", "AMG_REPO", "pass owner/name of the repository the pull request lives in")
  }
  if (typeof marker !== "string" || marker.trim() === "") {
    throw new AutomergeGateError("inputs", "the marker is empty", "AMG_MARKER", "pass the registered marker string the declared writer posts")
  }
  if (typeof writer !== "string" || writer.trim() === "") {
    throw new AutomergeGateError("inputs", "the declared writer is empty", "AMG_WRITER", "declare the RELEASE_JUDGE_BOT_LOGIN repository variable with the one login whose verdict marker counts; an undeclared writer refuses every arming")
  }
  if (!/^\d+$/.test(String(pr ?? ""))) {
    throw new AutomergeGateError("inputs", "the pull request number is not a number", `AMG_PR_NUMBER=${JSON.stringify(String(pr ?? ""))}`, "pass the pull request number (in a workflow: github.event.pull_request.number || github.event.issue.number through the step env)")
  }
  if (typeof token !== "string" || token === "") {
    throw new AutomergeGateError("inputs", "the API token is empty", "AMG_TOKEN/GITHUB_TOKEN", "pass a token with pull-request read access (the app token or secrets.GITHUB_TOKEN); the empty value is never echoed")
  }
  const headers = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "X-GitHub-Api-Version": "2022-11-28",
  }
  const get = async (path, what) => {
    let response
    try {
      response = await fetchImpl(`${API_ROOT}/repos/${repo}${path}`, { headers })
    } catch (error) {
      throw new AutomergeGateError("api", `the ${what} request failed (${error.message})`, path, "check the network and the token, then re-run")
    }
    let body
    try {
      body = await response.json()
    } catch (error) {
      throw new AutomergeGateError("api", `the ${what} request answered ${response.status} with an unparseable body (${error.message})`, path, "check the network and the token, then re-run")
    }
    if (!response.ok) {
      throw new AutomergeGateError("api", `the ${what} request answered ${response.status} (${body?.message ?? "no message"})`, path, "check the repository, the pull request number and the token scopes, then re-run")
    }
    return body
  }

  const pull = await get(`/pulls/${pr}`, "pull-request")
  if (pull?.state !== "open" || (pull?.merged_at ?? null) !== null) {
    throw new AutomergeGateError("pr-state", `the pull request is ${pull?.merged ? "merged" : pull?.state ?? "unknown"}, not open`, String(pr), "the verdict gate guards an open pull request; a merged or closed one is past the gate")
  }
  if (pull?.draft === true) {
    throw new AutomergeGateError("pr-state", "the pull request is a draft", String(pr), "auto-merge never arms on a draft; mark it ready for review first")
  }
  const head = pull?.head?.sha
  if (typeof head !== "string" || !SHA_PATTERN.test(head)) {
    throw new AutomergeGateError("api", "the pull request answer carries no head sha", String(pr), "check the repository and the pull request number, then re-run")
  }

  const comments = await walkComments({ get, pr })
  const undeclaredWriters = []
  for (const entry of comments) {
    if (typeof entry?.body === "string" && entry.body.includes(marker) && entry?.user?.login !== writer && !undeclaredWriters.includes(entry.user?.login)) {
      undeclaredWriters.push(entry.user?.login)
    }
  }
  const markerComment = findVerdictMarker(comments, marker, writer)
  if (markerComment === null) {
    const seen = undeclaredWriters.length > 0 ? ` (marker comments by undeclared writer(s) ${undeclaredWriters.map((login) => JSON.stringify(login)).join(", ")} do not count)` : ""
    throw new AutomergeGateError("no-verdict-marker", `no comment by the declared writer ${JSON.stringify(writer)} carries the verdict marker${seen}`, writer, "the judge panel posts the marker comment on the pull request from the declared writer identity; green CI alone never arms a merge")
  }
  if (!markerComment.body.includes(head)) {
    const attested = shaMentions(markerComment.body)[0] ?? "none"
    throw new AutomergeGateError("marker-head-mismatch", `the latest verdict marker attests ${attested.slice(0, 12)}, not the current head ${head.slice(0, 12)} (the head moved after the verdict)`, attested.slice(0, 12), "re-run the judge panel on the current head so it posts a fresh marker; a stale verdict never arms or keeps a merge")
  }
  return { head, attestedSha: head }
}

// the CLI the workflow step runs: every input arrives through the step's own
// env (never through a workflow expression in the script text), the OK line
// and the typed refusal line go where the runner shows them, and the exit
// codes are 0 (green) and 1 (typed refusal).
const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain) {
  const env = process.env
  try {
    const result = await runAutomergeGate({
      repo: env.AMG_REPO,
      pr: env.AMG_PR_NUMBER,
      marker: env.AMG_MARKER,
      writer: env.AMG_WRITER,
      token: env.AMG_TOKEN ?? env.GITHUB_TOKEN,
    })
    console.log(`automerge-gate: OK (marker by ${env.AMG_WRITER} attests ${result.attestedSha.slice(0, 12)}; current head ${result.head.slice(0, 12)})`)
    if (env.GITHUB_OUTPUT) {
      const { appendFileSync } = await import("node:fs")
      appendFileSync(env.GITHUB_OUTPUT, `gate=pass\nhead=${result.head}\n`)
    }
  } catch (error) {
    if (error instanceof AutomergeGateError) {
      console.error(error.message)
      process.exit(1)
    }
    throw error
  }
}

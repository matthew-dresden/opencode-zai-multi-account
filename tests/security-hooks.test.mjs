// Tests for the pre-push secret-scan gate: githooks/pre-push and the
// scripts/security/scan-push-range.sh scan it delegates to.
//
// Every test builds a throwaway git repo under os.tmpdir(). All secret-shaped
// material is generated at runtime; no secret-shaped literal exists in this
// file. Requires gitleaks on PATH.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");
const prePushHook = join(repoRoot, "githooks", "pre-push");

// gitleaks exits 1 when it reports findings.
const LEAKS_FOUND_EXIT = 1;

// Upper bound for the secret generation; exhausting it means the generator or
// the gitleaks rule is broken, which must fail loudly.
const MAX_GENERATION_ATTEMPTS = 1000;

const created = [];

function hermeticEnv(home) {
  return {
    PATH: process.env.PATH,
    HOME: home,
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_SYSTEM: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Gate Test",
    GIT_AUTHOR_EMAIL: "gate-test@example.invalid",
    GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
    GIT_COMMITTER_NAME: "Gate Test",
    GIT_COMMITTER_EMAIL: "gate-test@example.invalid",
    GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
  };
}

function run(command, args, { cwd, env, input }) {
  return spawnSync(command, args, { cwd, env, encoding: "utf8", input });
}

function mustRun(command, args, ctx) {
  const result = run(command, args, ctx);
  assert.equal(
    result.status,
    0,
    `${command} ${args.join(" ")} failed (${result.status}): ${result.stderr}`,
  );
  return result;
}

async function makeTempDir(label) {
  const dir = await mkdtemp(join(tmpdir(), `gate-test-${label}-`));
  created.push(dir);
  return dir;
}

let probeDir;

// One scratch dir, created on first use, shared by every generation probe.
function getProbeDir() {
  if (probeDir === undefined) {
    probeDir = mkdtempSync(join(tmpdir(), "gate-test-probe-"));
    created.push(probeDir);
  }
  return probeDir;
}
// A fresh runtime-generated generic-api-key-shaped value. gitleaks' rule drops
// some random values (stopword substrings), so each candidate is probed with
// gitleaks itself and regenerated until it is certain to be reported.
function generateSecretValue() {
  const dir = getProbeDir();
  const env = { PATH: process.env.PATH };
  for (let attempt = 0; attempt < MAX_GENERATION_ATTEMPTS; attempt += 1) {
    const value = randomBytes(24).toString("base64url");
    writeFileSync(join(dir, "probe.conf"), secretLine(value));
    const probe = run(
      "gitleaks",
      ["detect", "--source", dir, "--no-git", "--no-banner", "--redact"],
      { cwd: dir, env },
    );
    if (probe.status === LEAKS_FOUND_EXIT) return value;
    assert.equal(probe.status, 0, `gitleaks probe failed: ${probe.stderr}`);
  }
  throw new Error(`no gitleaks-detectable secret value after ${MAX_GENERATION_ATTEMPTS} attempts`);
}

function secretLine(value) {
  return `api_key = "${value}"\n`;
}

async function makeRepo(label) {
  const dir = await makeTempDir(label);
  const home = await makeTempDir(`${label}-home`);
  const ctx = { cwd: dir, env: hermeticEnv(home) };
  mustRun("git", ["init", "--quiet", "--initial-branch=main"], ctx);
  mustRun("git", ["config", "commit.gpgsign", "false"], ctx);
  return { dir, ctx };
}

function commitFile(repo, relPath, content, message) {
  return writeFile(join(repo.dir, relPath), content).then(() => {
    mustRun("git", ["add", relPath], repo.ctx);
    mustRun("git", ["commit", "--quiet", "-m", message], repo.ctx);
  });
}

// Commits a new finding on a ref that is not checked out afterwards, then
// returns to main: "branch" leaves a side branch, "tag" leaves only a tag whose
// commit is on no branch.
async function commitOffMain(repo, kind, relPath, content) {
  if (kind === "branch") {
    mustRun("git", ["checkout", "--quiet", "-b", "side"], repo.ctx);
  } else {
    mustRun("git", ["checkout", "--quiet", "--detach"], repo.ctx);
  }
  await commitFile(repo, relPath, content, "off-main finding");
  if (kind === "tag") mustRun("git", ["tag", "orphan-tag"], repo.ctx);
  mustRun("git", ["checkout", "--quiet", "main"], repo.ctx);
  const containing = mustRun("git", ["branch", "--contains", kind === "tag" ? "orphan-tag" : "side"], repo.ctx);
  assert.equal(
    containing.stdout.includes("main"),
    false,
    "the off-main commit must not be reachable from main",
  );
}

// A PATH holding only the named tools (symlinks; sh and git always, plus
// extraTools such as dirname and cat for the hook preamble), so gitleaks is
// unreachable.
async function pathWithoutGitleaks(extraTools = []) {
  const binDir = await makeTempDir("bin");
  for (const tool of ["sh", "git", ...extraTools]) {
    const resolved = mustRun("sh", ["-c", `command -v ${tool}`], {
      cwd: binDir,
      env: { PATH: process.env.PATH },
    }).stdout.trim();
    await symlink(resolved, join(binDir, tool));
  }
  const probe = run("sh", ["-c", "command -v gitleaks"], { cwd: binDir, env: { PATH: binDir } });
  assert.notEqual(probe.status, 0, "gitleaks must be unreachable on the restricted PATH");
  return binDir;
}

function output(result) {
  return `${result.stdout}${result.stderr}`;
}

// A pre-push stdin line: <local_ref> <local_sha> <remote_ref> <remote_sha>.
const ALL_ZEROS = "0".repeat(40);

function pushLine(repo, { localRef = "refs/heads/main", localSha = "HEAD", remoteRef = localRef, remoteSha = ALL_ZEROS } = {}) {
  const resolvedLocal = localSha === "HEAD" ? mustRun("git", ["rev-parse", "HEAD"], repo.ctx).stdout.trim() : localSha;
  return `${localRef} ${resolvedLocal} ${remoteRef} ${remoteSha}\n`;
}

after(async () => {
  await Promise.all(created.map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("githooks/pre-push", () => {
  it("passes when nothing is pushed (empty stdin)", async () => {
    const repo = await makeRepo("hook-empty-stdin");
    await commitFile(repo, "readme.txt", "hello\n", "init");
    // An off-range finding: if the hook scanned anything at all, this would block.
    const offSecret = generateSecretValue();
    await commitOffMain(repo, "branch", "off.conf", secretLine(offSecret));
    const result = run("sh", [prePushHook], repo.ctx);
    assert.equal(result.status, 0, output(result));
    assert.doesNotMatch(output(result), /leaks found|commits scanned/, "gitleaks must not have run");
  });

  it("passes a clean push and blocks a new finding carried by the pushed range", async () => {
    const repo = await makeRepo("hook");
    await commitFile(repo, "readme.txt", "hello\n", "init");
    const pushedBefore = mustRun("git", ["rev-parse", "HEAD"], repo.ctx).stdout.trim();
    const clean = run("sh", [prePushHook], { ...repo.ctx, input: pushLine(repo, { remoteSha: ALL_ZEROS }) });
    assert.equal(clean.status, 0, output(clean));

    const fresh = generateSecretValue();
    await commitFile(repo, "other.conf", secretLine(fresh), "add another config");
    const blocked = run("sh", [prePushHook], { ...repo.ctx, input: pushLine(repo, { remoteSha: pushedBefore }) });
    assert.equal(blocked.status, 1, output(blocked));
    assert.match(output(blocked), /leaks found: 1\b/);
    assert.match(output(blocked), /PUSH BLOCKED/);
    assert.ok(!output(blocked).includes(fresh), "hook output must not contain the secret value");
  });

  it("does not block a clean push when an unrelated tag carries a finding, in a shared clone (AzDO 2982)", async () => {
    const repo = await makeRepo("hook-unrelated-tag");
    await commitFile(repo, "readme.txt", "hello\n", "init");
    const fresh = generateSecretValue();
    await commitOffMain(repo, "tag", "side.conf", secretLine(fresh));
    const before = mustRun("git", ["rev-parse", "HEAD"], repo.ctx).stdout.trim();

    // The push carries only main's clean tip; the finding lives on a tag the
    // push does not transfer. The range-scoped hook must not block on it.
    const result = run("sh", [prePushHook], { ...repo.ctx, input: pushLine(repo, { remoteSha: before }) });
    assert.equal(result.status, 0, `unrelated-tag finding must not block a clean push: ${output(result)}`);
    assert.ok(!output(result).includes(fresh), "hook output must not contain the secret value");
  });

  it("blocks a new finding pushed on a brand-new branch", async () => {
    const repo = await makeRepo("hook-new-branch");
    await commitFile(repo, "readme.txt", "hello\n", "init");
    const fresh = generateSecretValue();
    await commitOffMain(repo, "branch", "side.conf", secretLine(fresh));
    const sideSha = mustRun("git", ["rev-parse", "side"], repo.ctx).stdout.trim();

    const result = run("sh", [prePushHook], {
      ...repo.ctx,
      input: `refs/heads/side ${sideSha} refs/heads/side ${ALL_ZEROS}\n`,
    });
    assert.equal(result.status, 1, output(result));
    assert.match(output(result), /leaks found: 1\b/);
    assert.match(output(result), /PUSH BLOCKED/);
    assert.ok(!output(result).includes(fresh), "hook output must not contain the secret value");
  });

  it("skips deletions and still scans the other pushed refs", async () => {
    const repo = await makeRepo("hook-deletion");
    await commitFile(repo, "readme.txt", "hello\n", "init");
    const fresh = generateSecretValue();
    await commitFile(repo, "other.conf", secretLine(fresh), "add another config");

    const result = run("sh", [prePushHook], {
      ...repo.ctx,
      input: `refs/tags/gone ${ALL_ZEROS} refs/tags/gone ${ALL_ZEROS}\n${pushLine(repo, { remoteSha: ALL_ZEROS })}`,
    });
    assert.equal(result.status, 1, output(result));
    assert.match(output(result), /leaks found: 1\b/);
    assert.match(output(result), /PUSH BLOCKED/);
    assert.ok(!output(result).includes(fresh), "hook output must not contain the secret value");
  });

  it("passes a push of only deletions without scanning", async () => {
    const repo = await makeRepo("hook-only-deletions");
    await commitFile(repo, "readme.txt", "hello\n", "init");
    const result = run("sh", [prePushHook], {
      ...repo.ctx,
      input: `refs/tags/gone ${ALL_ZEROS} refs/tags/gone ${ALL_ZEROS}\n`,
    });
    assert.equal(result.status, 0, output(result));
    assert.doesNotMatch(output(result), /leaks found|commits scanned/, "gitleaks must not have run");
  });

  it("passes a clean creation push in a clone holding several unrelated finding-bearing refs (AzDO 2982)", async () => {
    const repo = await makeRepo("hook-multi-ref-clean");
    await commitFile(repo, "readme.txt", "hello\n", "init");
    // Two non-pushed refs, each carrying its own finding: with per-exclusion
    // --not toggles one of them flips back into the scan range and blocks.
    const tagSecret = generateSecretValue();
    await commitOffMain(repo, "tag", "tag.conf", secretLine(tagSecret));
    const sideSecret = generateSecretValue();
    await commitOffMain(repo, "branch", "side.conf", secretLine(sideSecret));

    const result = run("sh", [prePushHook], { ...repo.ctx, input: pushLine(repo, { remoteSha: ALL_ZEROS }) });
    assert.equal(result.status, 0, `clean creation push must not block on unrelated refs: ${output(result)}`);
    assert.ok(!output(result).includes(tagSecret), "hook output must not contain the secret value");
    assert.ok(!output(result).includes(sideSecret), "hook output must not contain the secret value");
  });

  it("blocks a finding-carrying creation push even when a local tag marks its tip (AzDO 2982)", async () => {
    const repo = await makeRepo("hook-multi-ref-finding");
    await commitFile(repo, "readme.txt", "hello\n", "init");
    const fresh = generateSecretValue();
    await commitOffMain(repo, "branch", "side.conf", secretLine(fresh));
    const sideSha = mustRun("git", ["rev-parse", "side"], repo.ctx).stdout.trim();
    // A local tag marks the finding tip itself: a scoping that excludes it
    // would scan zero commits and silently allow the push.
    mustRun("git", ["tag", "tip-tag", sideSha], repo.ctx);

    const result = run("sh", [prePushHook], {
      ...repo.ctx,
      input: `refs/heads/side ${sideSha} refs/heads/side ${ALL_ZEROS}\n`,
    });
    assert.equal(result.status, 1, `a pushed finding must block even when a local tag marks its tip: ${output(result)}`);
    assert.match(output(result), /leaks found: 1\b/);
    assert.match(output(result), /PUSH BLOCKED/);
    assert.ok(!output(result).includes(fresh), "hook output must not contain the secret value");
  });

  it("scans the creation half of a mixed update-plus-creation push (AzDO 2982)", async () => {
    const repo = await makeRepo("hook-mixed");
    await commitFile(repo, "readme.txt", "hello\n", "init");
    const updateBase = mustRun("git", ["rev-parse", "HEAD"], repo.ctx).stdout.trim();
    const fresh = generateSecretValue();
    await commitOffMain(repo, "branch", "side.conf", secretLine(fresh));
    const sideSha = mustRun("git", ["rev-parse", "side"], repo.ctx).stdout.trim();

    const result = run("sh", [prePushHook], {
      ...repo.ctx,
      input: `refs/heads/main ${updateBase} refs/heads/main ${updateBase}\nrefs/heads/side ${sideSha} refs/heads/side ${ALL_ZEROS}\n`,
    });
    assert.equal(result.status, 1, output(result));
    assert.match(output(result), /leaks found: 1\b/);
    assert.match(output(result), /PUSH BLOCKED/);
    assert.ok(!output(result).includes(fresh), "hook output must not contain the secret value");
  });

  it("passes a creation push in a clone whose fetched remote-tracking refs carry findings (AzDO 2982)", async () => {
    const repo = await makeRepo("hook-multi-remote");
    await commitFile(repo, "readme.txt", "hello\n", "init");
    // Two fetched remote-tracking refs, EACH carrying a finding: the correct
    // script excludes both (>=2 exclusions, one --not) and passes; a script
    // with per-exclusion --not toggles flips the second ref back into the
    // scan and blocks. This is also the only non-degenerate exercise of the
    // remote-tracking exclusion loop and its sha normalization.
    const originA = await makeRepo("hook-multi-remote-a");
    const originB = await makeRepo("hook-multi-remote-b");
    const secretA = generateSecretValue();
    await commitFile(originA, "a.conf", secretLine(secretA), "origin-a finding");
    const secretB = generateSecretValue();
    await commitFile(originB, "b.conf", secretLine(secretB), "origin-b finding");
    mustRun("git", ["fetch", "--quiet", originA.dir, "main:refs/remotes/origin/a"], repo.ctx);
    mustRun("git", ["fetch", "--quiet", originB.dir, "main:refs/remotes/origin/b"], repo.ctx);
    await commitFile(repo, "clean.txt", "hello\n", "clean work on top");

    const result = run("sh", [prePushHook], { ...repo.ctx, input: pushLine(repo, { remoteSha: ALL_ZEROS }) });
    assert.equal(result.status, 0, `remote-known findings must not block: ${output(result)}`);
    assert.ok(!output(result).includes(secretA), "hook output must not contain the secret value");
    assert.ok(!output(result).includes(secretB), "hook output must not contain the secret value");
  });

  it("blocks a genuinely new finding beyond the fetched remote-tracking refs (AzDO 2982)", async () => {
    const repo = await makeRepo("hook-remote-new-finding");
    await commitFile(repo, "readme.txt", "hello\n", "init");
    const origin = await makeRepo("hook-remote-new-finding-origin");
    await commitFile(origin, "origin.txt", "hello\n", "origin clean");
    mustRun("git", ["fetch", "--quiet", origin.dir, "main:refs/remotes/origin/main"], repo.ctx);
    const fresh = generateSecretValue();
    await commitFile(repo, "fresh.conf", secretLine(fresh), "fresh finding beyond fetched");

    const result = run("sh", [prePushHook], { ...repo.ctx, input: pushLine(repo, { remoteSha: ALL_ZEROS }) });
    assert.equal(result.status, 1, output(result));
    assert.match(output(result), /leaks found: 1\b/);
    assert.match(output(result), /PUSH BLOCKED/);
    assert.ok(!output(result).includes(fresh), "hook output must not contain the secret value");
  });

  it("scans a creation-style push whose remote sha is unknown to this clone (AzDO 2982)", async () => {
    const repo = await makeRepo("hook-unknown-remote");
    await commitFile(repo, "readme.txt", "hello\n", "init");
    const fresh = generateSecretValue();
    await commitFile(repo, "fresh.conf", secretLine(fresh), "fresh finding");
    // Valid hex, but no such object exists here: the update branch's
    // cat-file probe fails and the line must fall back to the creation
    // branch, scanning the pushed tip.
    const absentSha = "e".repeat(40);
    const result = run("sh", [prePushHook], {
      ...repo.ctx,
      input: pushLine(repo, { remoteSha: absentSha }),
    });
    assert.equal(result.status, 1, output(result));
    assert.match(output(result), /leaks found: 1\b/);
    assert.match(output(result), /PUSH BLOCKED/);
    assert.ok(!output(result).includes(fresh), "hook output must not contain the secret value");
  });

  it("fails fast on a malformed local sha and performs no scan", async () => {
    const repo = await makeRepo("hook-bad-local-sha");
    await commitFile(repo, "readme.txt", "hello\n", "init");
    const badSha = "g".repeat(40);
    const result = run("sh", [prePushHook], {
      ...repo.ctx,
      input: `refs/heads/main ${badSha} refs/heads/main ${ALL_ZEROS}\n`,
    });
    assert.notEqual(result.status, 0, output(result));
    assert.match(output(result), /malformed pre-push line/);
    assert.doesNotMatch(output(result), /leaks found|commits scanned/, "gitleaks must not have run");
  });

  it("fails fast on a malformed remote sha and performs no scan", async () => {
    const repo = await makeRepo("hook-bad-remote-sha");
    await commitFile(repo, "readme.txt", "hello\n", "init");
    const localSha = mustRun("git", ["rev-parse", "HEAD"], repo.ctx).stdout.trim();
    const badSha = "z".repeat(40);
    const result = run("sh", [prePushHook], {
      ...repo.ctx,
      input: `refs/heads/main ${localSha} refs/heads/main ${badSha}\n`,
    });
    assert.notEqual(result.status, 0, output(result));
    assert.match(output(result), /malformed pre-push line/);
    assert.doesNotMatch(output(result), /leaks found|commits scanned/, "gitleaks must not have run");
  });

  it("blocks and names gitleaks when gitleaks is not on PATH", async () => {
    const repo = await makeRepo("hook-no-gitleaks");
    await commitFile(repo, "readme.txt", "hello\n", "init");
    // The hook itself needs dirname and cat besides sh and git; only the
    // scanner (gitleaks) is removed from PATH.
    const binDir = await pathWithoutGitleaks(["dirname", "cat"]);
    const result = run("sh", [prePushHook], {
      cwd: repo.dir,
      env: { ...repo.ctx.env, PATH: binDir },
      input: pushLine(repo, { remoteSha: ALL_ZEROS }),
    });
    assert.notEqual(result.status, 0, output(result));
    assert.match(output(result), /gitleaks is not on PATH/);
    assert.match(output(result), /PUSH BLOCKED/);
    assert.doesNotMatch(output(result), /leaks found|commits scanned/, "gitleaks must not have run");
  });
});

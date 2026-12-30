# Changelog

## [2.4.0] - 2026-12-30

### Added

- the dispatch listener and the automerge plane's release emission (AzDO #3249) (#49)

### Maintenance

- correct the custody prose to the srs model of record - the repo-level pair feeds the dispatch mint (#50)
- pin every action to a commit SHA and align the verdict gate's required checks (AzDO #3114) (#43)
- port the never-skip gate redesign (pull_request-only, kit pin 9971afac) (#40)
- the verdict-gate resolve-test steps ride GITHUB_TOKEN, not the anonymous quota (the csm #34 precedent shape) (#36)
- bind the kit pin - advance to fc6b650 and add the gate-pin binding test (zai #33 adjudication follow-up) (#35)
- the mutation report rides the kit's reusable workflow - the advisory StrykerJS score per PR (AzDO #2963) (#34)
- the kit caller grants its nested jobs' contents:read request (AzDO #2961) (#33)
- the release flow rides the shared kit's reusable workflow (AzDO #2962) (#32)
- the caller rides pull_request - pull_request_target is platform-blocked (AzDO 2982) (#30)

## [2.3.0] - 2026-12-14

### Maintenance

- the disarm mutation rides gh's typed field (-F), not the raw field (-f) (#31)
- the automerge arms only on a verdict marker attesting the current head (AzDO 2982) (#27)

## [2.2.0] - 2026-12-13

### Maintenance

- add the release kit verdict gate caller (AzDO #2979) (#25)

## [2.1.4] - 2026-12-13

### Fixed

- the pre-push secret scan is scoped to the pushed range (AzDO 2982) (#22)

## [2.1.3] - 2026-12-13

### Maintenance

- the #224 estate chain verifies end to end - the ratified caps arrive intact, the storm never exceeds the cap (AzDO #2984) (#23)

## [2.1.2] - 2026-12-09

### Fixed

- publish the release branch fast-forward and reuse an open release PR (AzDO #3117) (#19)

## [2.1.1] - 2026-12-09

### Fixed

- scrub key material from every error and log line at one choke point (AzDO #3106) (#18)

## [2.1.0] - 2026-12-08

### Added

- enforce the estate-rendered zai-limits.json provider concurrency caps (AzDO #3062) (#15)
- promote opencode-zai-multi-account-mac-dev dev main to production main (the 2026-11-28 wave) (#8)

### Fixed

- install pinned gitleaks in Main Validation so the npm pack prepare hook can run (AzDO #3116) (#16)
- name the real cause of pool read/parse/watch failures (#12)
- reject invalid numeric env instead of silently using defaults (#13)
- the host allowlist gates the Authorization injection (fail-closed) (#11)

### Maintenance

- report actionlint on every PR and add CODEOWNERS and a verdict-gate PR template (#14)
- bump actions/checkout from 4 to 7 (#10)
- bump actions/setup-node from 4 to 7 (#9)

## [2.0.0] - 2026-11-22

### Breaking Changes

- feat!: serve every `zai-max-*` provider with isolated per-provider key pools, rotation, cooldown, and quota hold-and-resume
- feat!: remove the v1 `auth: { provider, loader }` export and the `server()` compat shape; the plugin is now a native v2 `{ id, setup }` plugin and never falls back to stored auth - an unusable pool fails fast
- feat!: rename `ZAI_ACCOUNTS_PATH` to `ZAI_ACCOUNTS_DIR` (per-provider pool files `zai-accounts-<providerID>.json`) and `ZAI_QUOTA_WAIT_POLL_MS` to `ZAI_QUOTA_POLL_MS`

### Added

- fail-fast error contract naming the provider, pool path, and the SSM re-derive command
- 429 hold stash keyed by provider+session, so a hold on one provider never delays another
- event-driven pool reload via fs.watch plus mtime re-check on read (no periodic timers)
- structured JSONL logs for every state transition, provider-tagged, keys masked to first4/last4
- SPIKE-RESULTS.md recording the empirical opencode 2.3.2 hook API verification (provider id exposure, zero-credential dispatch, fail-fast throw semantics, retry decision override)

### Maintenance

- CI lint step runs `npm run lint` (node --check over all shipped sources, local-CI 1:1); tarball allowlist covers the new src modules

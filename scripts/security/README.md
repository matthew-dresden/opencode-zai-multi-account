# Security kit

Enforces the house rule: no secret-shaped material (real, test, or synthetic) in code or git history, ever. Real credentials are fetched from AWS SSM at runtime; test crypto material is generated at runtime.

- Install: `scripts/security/install-hooks.sh` (requires gitleaks on PATH).
- `githooks/pre-commit` scans staged changes; `githooks/pre-push` runs `scripts/security/scan-push-range.sh`: the commits the push transfers (AzDO 2982, owner approved 2026-12-08: the hook scan is scoped to the pushed range so unrelated tags and branches that are not ancestors of a pushed tip no longer block a push in a shared clone). Per pushed ref, the scan covers the pushed sha minus the remote's sha for an update, and the pushed commits minus the remote-tracking refs for a creation; deletions transfer nothing and are skipped; malformed pre-push input fails the push without a scan. gitleaks picks up the repository's `.gitleaks.toml` from the source directory, the same auto-discovery the previous whole-history run relied on.
- CI (`.github/workflows/security.yml`) runs the full-history `gitleaks detect` on every push and PR (gitleaks pinned to v8.30.1) - the backstop that catches a finding outside a push's range and the gate that holds when the local hook is missing.
- A finding blocks the operation: remove the material (or purge history with `git filter-repo`) and use runtime generation instead.

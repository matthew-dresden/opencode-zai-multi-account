"""Shared constants for the CI checks (PR-title validation, release-commit
detection, version immutability). The release pipeline itself (version
calculation, changelog, release branch, tagging) moved to the shared
opencode-release-kit; only the constants these checks still consume live here.
"""

import re

# Version files managed exclusively by the release pipeline
VERSION_FILE_PATHS = ("package.json",)

# Conventional commit parsing
CONVENTIONAL_COMMIT_PATTERN = re.compile(
    r"^(feat|fix|chore|docs|style|refactor|test|perf|build|ci|revert|release|meta|module)"
    r"(\([a-zA-Z0-9_/-]+\))?(!)?:\s(.+)$"
)
MINOR_TYPES = frozenset(
    {"feat", "perf", "build", "ci", "revert", "release", "meta", "module"}
)
PATCH_TYPES = frozenset({"fix", "chore", "docs", "style", "refactor", "test"})

# Release commit parsing: captures the version from "chore(release): vX.Y.Z"
RELEASE_COMMIT_VERSION_PATTERN = re.compile(r"^chore\(release\):\s*v?(\d+\.\d+\.\d+)")

"""Publish the release commit to release/<tag> as a fast-forward update.

The release-pr job resets to origin/main, edits the version files and the
changelog, and leaves those edits uncommitted. A remote release/<tag> branch
can already exist from an earlier run (every main push before the release PR
merges recomputes the same version), so a commit built from scratch on main
would be rejected as non-fast-forward. This module builds the release commit
with plumbing instead, so history only ever grows from the existing branch:

    - branch absent on the remote: one commit on top of the base ref (when the
      staged tree equals the base tree there is nothing to release and the
      module exits 1 without pushing);
    - branch present: one commit on top of the remote tip, plus the base ref
      as a second parent only when the remote tip does not already contain it;
    - branch present with the same tree and already containing the base:
      nothing to publish, no push.

The push is always a plain `git push <remote> <commit>:refs/heads/<branch>`:
no force flag and no lease. A rejected push exits 1.

Preconditions: the working tree holds the release file changes on top of the
base ref, and git has a committer identity (the workflow configures one).

Usage:
    python3 -m ci.publish_release_branch \
        --tag v1.2.0 \
        --message "chore(release): v1.2.0" \
        --output "$GITHUB_OUTPUT"

Outputs written to --output when given:
    published: true when a commit was pushed, false when nothing changed
    branch: the release branch name

One result line is printed to stdout: published=<bool> branch=<name> commit=<sha>.

Exit code 0 on success, 1 on error. The error is written to stderr as one
`::error::` workflow command whose data is escaped (percent, CR, LF), so
multi-line git stderr cannot start a second command.
"""

import argparse
import pathlib
import subprocess
import sys
from typing import NoReturn

from ci.constants import (
    RELEASE_BASE_REF,
    RELEASE_BRANCH_PREFIX,
    RELEASE_REMOTE,
)

# ls-remote --exit-code: 0 = a matching ref exists, 2 = no matching ref.
# Every other status is a real failure (unreachable remote, bad auth, ...).
LS_REMOTE_NO_MATCH = 2

# merge-base --is-ancestor: 0 = is an ancestor, 1 = is not. Anything else is an error.
NOT_AN_ANCESTOR = 1



class PublishError(Exception):
    """A precondition of publishing is not met (not a failed git call)."""


def escape_annotation_data(text: str) -> str:
    """Escape text for the data part of a GitHub Actions workflow command."""
    return text.replace("%", "%25").replace("\r", "%0D").replace("\n", "%0A")


def git(*args: str) -> str:
    """Run git and return its stdout with the trailing newline stripped.

    Raises:
        subprocess.CalledProcessError: On any non-zero exit.
    """
    result = subprocess.run(
        ["git", *args],
        capture_output=True,
        text=True,
        check=True,
    )
    return result.stdout.strip()


def stage_tree() -> str:
    """Stage every working tree change and return the resulting tree id."""
    git("add", "-A")
    return git("write-tree")


def remote_branch_exists(remote: str, branch: str) -> bool:
    """Report whether the remote has the branch; only exit code 2 means absent."""
    try:
        git("ls-remote", "--exit-code", "--heads", remote, f"refs/heads/{branch}")
    except subprocess.CalledProcessError as error:
        if error.returncode == LS_REMOTE_NO_MATCH:
            return False
        raise
    return True


def fetch_remote_tip(remote: str, branch: str) -> str:
    """Fetch the remote branch and return its tip commit id."""
    git("fetch", remote, f"refs/heads/{branch}")
    return git("rev-parse", "FETCH_HEAD^{commit}")


def is_ancestor(ancestor: str, descendant: str) -> bool:
    """Report whether ancestor is reachable from descendant."""
    try:
        git("merge-base", "--is-ancestor", ancestor, descendant)
    except subprocess.CalledProcessError as error:
        if error.returncode == NOT_AN_ANCESTOR:
            return False
        raise
    return True


def tree_of(commit: str) -> str:
    """Return the tree id of a commit."""
    return git("rev-parse", f"{commit}^{{tree}}")


def create_commit(tree: str, parents: list[str], message: str) -> str:
    """Create a commit object for the tree with the given parents."""
    parent_args = [arg for parent in parents for arg in ("-p", parent)]
    return git("commit-tree", tree, *parent_args, "-m", message)


def push_commit(remote: str, commit: str, branch: str) -> None:
    """Push the commit to the branch with a plain, non-forced push."""
    git("push", remote, f"{commit}:refs/heads/{branch}")


def write_output(path: str, published: bool, branch: str) -> None:
    """Append the result to a GitHub Actions output file."""
    with pathlib.Path(path).open("a") as f:
        f.write(f"published={'true' if published else 'false'}\n")
        f.write(f"branch={branch}\n")


def publish(remote: str, base: str, branch: str, message: str) -> tuple[bool, str]:
    """Publish the staged release tree to the remote branch.

    Returns:
        (published, commit): whether a push happened, and the branch tip commit.
    """
    tree = stage_tree()
    base_commit = git("rev-parse", "--verify", f"{base}^{{commit}}")

    if not remote_branch_exists(remote, branch):
        if tree_of(base_commit) == tree:
            raise PublishError(
                f"no release changes: the working tree equals {base}; update the "
                "version and changelog files before publishing"
            )
        parents = [base_commit]
    else:
        tip = fetch_remote_tip(remote, branch)
        base_contained = is_ancestor(base_commit, tip)
        if base_contained and tree_of(tip) == tree:
            print(
                f"Release branch {branch} on {remote} already holds this tree "
                f"and contains {base}; nothing to publish",
                file=sys.stderr,
            )
            return False, tip
        parents = [tip] if base_contained else [tip, base_commit]

    commit = create_commit(tree, parents, message)
    push_commit(remote, commit, branch)
    return True, commit


def fail(message: str) -> NoReturn:
    """Print one escaped ::error:: workflow command to stderr and exit 1."""
    print(f"::error::{escape_annotation_data(message)}", file=sys.stderr)
    sys.exit(1)


def main() -> None:
    """CLI entry point."""
    parser = argparse.ArgumentParser(
        description="Publish the release commit to release/<tag> as a fast-forward update"
    )
    parser.add_argument("--tag", required=True, help="Release tag, e.g. v1.2.0")
    parser.add_argument("--message", required=True, help="Release commit message")
    parser.add_argument("--remote", default=RELEASE_REMOTE, help="Remote to publish to")
    parser.add_argument(
        "--base", default=RELEASE_BASE_REF, help="Ref the release changes sit on top of"
    )
    parser.add_argument(
        "--branch-prefix",
        default=RELEASE_BRANCH_PREFIX,
        help="Prefix of the release branch name",
    )
    parser.add_argument("--output", help="Path to GitHub Actions output file")
    args = parser.parse_args()

    branch = f"{args.branch_prefix}{args.tag}"
    try:
        published, commit = publish(args.remote, args.base, branch, args.message)
    except subprocess.CalledProcessError as error:
        fail(
            f"{' '.join(error.cmd)} failed with exit code "
            f"{error.returncode}: {error.stderr.strip()}"
        )
    except PublishError as error:
        fail(str(error))

    print(
        f"published={'true' if published else 'false'} branch={branch} commit={commit}"
    )
    if args.output:
        write_output(args.output, published, branch)


if __name__ == "__main__":
    main()

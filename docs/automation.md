# Repository automation

This repository uses two GitHub Actions workflows to review, document, merge, and release owner pull requests.

## Pull request review and merge

`.github/workflows/auto-maintainer.yml` runs when an owner pull request is opened, reopened, synchronized, or marked ready for review, and can be run manually with a pull request number.

It only proceeds when all of these are true:

- The pull request comes from a branch in this repository, not a fork.
- The author is the repository owner.
- The base branch is `main`.
- The pull request is not a draft, has no merge conflicts, and is not too large.
- The `skip-auto-merge` label is absent.
- The pull request does not change workflows, release scripts, or installers.

The job installs dependencies, runs the repository checks, and asks an OpenCode agent to review the diff. The agent runs without a GitHub token. It may update `README.md`, `docs/`, and `CHANGELOG.md` only. Any edit outside that allowlist stops the job.

If the review passes, the workflow commits documentation changes to the pull request branch, re-runs checks, approves the pull request, and squash-merges it.

## Releases

`.github/workflows/release.yml` creates a GitHub release when code lands on `main`, or when started manually. It ignores changes that only touch documentation or automation.

- The default bump is a patch release.
- Add `release:minor` or `release:major` to the pull request to override the bump.
- Add `skip-release` to merge without releasing.
- Releases update `package.json`, `package-lock.json`, `rune/plugin.toml`, and the README/docs version references, then push a `vX.Y.Z` tag and publish generated release notes.

Release commits use `[skip ci]` and are ignored by the workflow.

## Controls

| Label | Effect |
| --- | --- |
| `skip-auto-merge` | Leave the pull request open for manual review. |
| `skip-release` | Merge normally without creating a release. |
| `release:patch` | Force a patch release. |
| `release:minor` | Force a minor release. |
| `release:major` | Force a major release. |

Manual re-run: **Actions → Auto maintainer → Run workflow**, then enter the pull request number. Manual release: **Actions → Release → Run workflow**.

## Configuration

- `OPENCODE_MODEL` repository variable: override the review model. Default: `opencode/deepseek-v4.1-flash-free`.
- `OPENCODE_API_KEY` repository secret: provider key if the selected model needs one.
- `OPENCODE_VERSION` repository variable: pin the OpenCode CLI version. Default: `2.4.3`.

The repository setting **Allow GitHub Actions to create and approve pull requests** must be enabled for the bot approval step.

## Limits

- The bot only auto-merges owner pull requests from this repository. Fork pull requests and collaborator pull requests stay manual.
- Workflow, release-script, and installer changes are always manual.
- The agent reviews at most 120 changed files or 4,000 changed lines.
- If branch protection requires checks that are still running, the direct merge can fail. The pull request stays open and the workflow reports it.
- The free model is rate-limited and may be unavailable. Set `OPENCODE_MODEL` and `OPENCODE_API_KEY` to use a paid model.

## Troubleshooting

- **The review job is skipped:** check the `skip-auto-merge` label, the author, the source branch, the draft state, the change size, and whether the pull request touches workflow or installer files.
- **The bot cannot approve:** enable **Allow GitHub Actions to create and approve pull requests** in the repository Actions settings.
- **No release was created:** the pull request may only change documentation or automation, may have the `skip-release` label, or may not have merged yet. Check the Release workflow run.
- **The review model is unavailable:** set the `OPENCODE_MODEL` repository variable and the matching `OPENCODE_API_KEY` secret.

# Draft CI

Open work in progress with `gh pr create --draft` or `draft=true`. Run
applicable tests locally and batch changes before pushing. Mark a PR ready when
it is ready for review so the applicable CI runs, even at the same commit.
Subsequent pushes to ready PRs use the existing path filters and change
selectors.

## When validation starts

Draft open, synchronize, reopen, conversion and retarget events defer optional
builds and tests before runner allocation, including job matrices and the
Showcase PR remote image builds. Ready open, reopen, synchronize and
`ready_for_review` events start applicable jobs. An `edited` event with
`changes.base` revalidates against the new target when ready and stays deferred
when draft. An ordinary title or body edit starts no new optional validation.

The Node/React workflow still runs all six combinations when applicable.
Integration Docs runs the validator's unit tests before doc tests on ready PRs.
Showcase runs the TS, Python and shell suites and builds the shell on ready PRs.
Starter smoke defers at `release-gate`, before planning or either image matrix.
Its schedule, manual dispatch and post-release smoke still run. The release
trigger checks that the upstream build actually succeeded.

Package snapshots publish on direct pushes and ready PRs touching packages.
Protected default-branch pushes in the source repository and tag pushes take
the direct route. Other branch pushes use a read-only lookup that matches open
PRs by head repository and ref, including upstream and commit associations for
forks. An active PR normally owns the preview. Incomplete association data
blocks the push preview when the PR could belong to that branch. A maintained
release line still publishes direct snapshots while its same-repository
backmerge to the default branch is a draft. RubyGems and NuGet validate
packaging on ready PRs and retain manual validation and release conditions.
The Showcase production build and deploy pipelines keep their existing
automatic and manual triggers.

## Checks that can start during draft development

| Workflows or jobs                                                                                                                   | What they check                                                                                                                                                                                              |
| ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `intelligence-runtimes.yml`                                                                                                         | Scope checks the actual PR merge tree. Runtime or shared-input changes select the six conformance legs. The gate rejects incomplete scope or coverage. This required exception also applies to merge queues. |
| `static_quality.yml`                                                                                                                | Formatting, lint and commit-message policy remain active. Package checks and the full workspace type job, including its Nx dependency builds, wait for readiness.                                            |
| `test_integration-docs.yml`                                                                                                         | The draft policy job checks model names in docs and starter source, deprecated imports against the baseline, and exact AG-UI pins. It installs locked dependencies without install scripts.                  |
| `showcase_validate.yml`                                                                                                             | Draft policy checks enforce coverage declarations, manifest and registry rules, symlinks, fixture tool surface and dependency pins. Shellcheck and Python lock verification run separately.                  |
| `security_zizmor.yml`, `lint-release-workflows.yml`, `plugin-skills-check.yml`, `package-licenses.yml`, `static_check-binaries.yml` | Security analysis, workflow and release configuration, plugin skill files, dependency licenses, and binary and repository configuration policy.                                                              |
| `static_channels-zod.yml`, `static_intelligence-env-names.yml`, `static_retired-anthropic-models.yml`, `static_starter-deps.yml`    | Contract and dependency policy for their configured paths.                                                                                                                                                   |
| `showcase_autoupdate_drift.yml`, `showcase_lint_prod.yml`, `showcase_validate-wiring.yml`, `integrations_parity.yml`                | Deployment and parity policy for the existing manifest, workflow and wiring inputs. The advisory digest audit runs on drafts and the Railway regression suite waits for readiness.                           |
| `static_danger.yml`, `static_breaking-changes.yml`                                                                                  | Changed-file consistency and release-line breaking-change policy. The release-line check also reads PR titles and descriptions on text edits.                                                                |
| `auto_merge_showcases.yml`, `update-branch.yml`, `cleanup_pr-caches.yml`                                                            | The existing bot identity and path policy, trusted label action, and PR-close cache cleanup.                                                                                                                 |

The release-line Danger check reruns its text policy on ordinary edits and
keeps the public API manifest verification on code and target changes. The
required runtime gate uses read-only evidence from the matching runtime run
for an ordinary edit. It verifies the PR, source repository, head, base,
merge parents, current lifecycle and attempt. It follows an eligible queued
or running validation for up to 40 minutes. It fails closed if no matching
run exists, if the latest attempt failed, or if API data or any required job
or suite is missing. A newer incomplete or contradictory run blocks reuse of
an earlier result. The lookup confirms the latest attempt through the workflow
run endpoint before accepting the scope, matrix and gate evidence. Partial
reruns that omit required jobs cannot prove coverage. The next qualifying ordinary event or
full rerun can supply evidence for the relevant validation. Merge queue
checks always validate the queue's actual inputs.

## Required checks and cancellation

The main ruleset requires `Intelligence runtime conformance` from GitHub
Actions. Branch metadata also advertises legacy Actions contexts `ESLint`,
`Prettier`, `Test (18.x)`, `TypeScript` and `Test (20.x)`. Their literal
names differ from the current tracked job producers. The Node/React job names
and current static policy jobs retain their existing names. Verify effective
branch protection before making any deferred job a required context. A skipped
job can satisfy GitHub's check state without providing validation.

Ignored edits use their own concurrency groups so they cannot replace pending
work or cancel active validation. Draft and ready events use different queues for
optional validation and required runtime conformance. New first-attempt pushes continue to supersede work
in their applicable groups. Reruns use separate groups for the optional
workflows and the runtime PR flow. The retained draft policies use their
existing groups where applicable. The workflows do not attempt cross-event
cancellation with a write token.

Native concurrency still uses arrival order. A delayed original event can
replace a newer arrival within its own group. A push excluded by existing path or branch
filters cannot cancel that workflow's previous run.

Run the local regression suite with `pnpm nx run repo-scripts:test-draft-ci`.
The suite checks the workflow YAML, lifecycle and concurrency rules, matrix
selection, nested build allocation, and the runtime gate's evidence cases.
Confirm live scheduling and check results on natural events before relying
on the rollout measurements.

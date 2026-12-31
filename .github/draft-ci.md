# Draft CI

Open work in progress with `gh pr create --draft` or `draft=true`. Run applicable tests locally as you work.
Avoid using GitHub Actions as an iterative development environment. Batch changes
and keep your PR in draft until ready for review. Mark ready when ready for review
so applicable CI can validate the changes. Ready PRs run the checks applicable to
their changes, including on subsequent pushes; this does not require opening
all PRs as drafts or change PR state automatically.

Eligible SDK/showcase unit, integration, Dojo, public example, visual, starter regression,
clean-install, community, Intelligence smoke/adapter, bundle, compatibility,
package-quality, and showcase image build checks defer at the job
level on draft open, push, and reopen. No runner is allocated to those jobs.
Existing path filters, change selectors, matrices, dependencies, commands,
runner providers, and permissions remain in place.

`ready_for_review` triggers validation even without a new commit. `edited`
also triggers it, so retargeting is evaluated against the new base; other ready
metadata edits can therefore repeat applicable checks. Returning to draft
suppresses new ordinary work. Deferred workflows use separate draft and ready concurrency groups.
First-attempt pushes replace earlier runs in the matching state group. Reruns
have their own groups.

## Coverage that stays active on drafts

- The Node/React unit matrix and type checks retain potentially required coverage.
  Formatting and lint remain active too; no required check names are changed.

- Required `Intelligence runtime conformance`, including its scope job and full
  matrix when selected. The gate still uses `always()` and explicit results
  from its own dependencies; failed, cancelled, or missing coverage fails closed.
  Ready, retarget, and return-to-draft events revalidate this workflow too.
- Security scanners, binary/configuration checks, licenses, dependency/model
  policy, formatting, lint, commit checks, wiring and parity checks, and mixed
  showcase validation. Docs model/import/pin policy still runs before doc tests.
- Release smoke tests and publishing workflows retain their existing triggers.
  Post-merge, merge queue, scheduled, manual, release, and reusable workflow
  behavior is retained. A manual dispatch still runs normal validation.

## Scoped cancellation across draft transitions

Dojo, Showcase Build Check, and Static Quality use native cancellation per
workflow, PR number, and draft or ready state. A new first-attempt push can
cancel preceding work in the matching group. A same-head ready event selects
ready validation and enters the ready group. Reruns use unique run and attempt
groups. Non-PR runs retain their ref groups.

The default-branch cleanup workflow also uses its existing Actions token
permission to cancel older, different-head first attempts across draft
transitions. It checks the workflow and PR association, requires the source to
match the live head and base of an open same-repository PR, and rechecks the
live PR and the candidate before cancelling. This cleanup runs independently
of native cancellation, change selection, and required checks.

The observer requires adoption on the default branch. It skips forks, reruns,
same-head work, missing or ambiguous associations, and tied timestamps.
Discovery is bounded to one page. API failures and filtered events can leave
older work active. A delayed first attempt can still displace a newer arrival
within its native state group.

## Cancellation for retained validation

Release-workflow lint, package licenses, binary/config checks, the auto-update
drift check, and starter smoke now share one cancellation group per workflow and
PR for ordinary runs. A new qualifying PR push replaces queued or running work
in that group, both during draft development and after review readiness. All
matrix legs belong to the same workflow run; they do not cancel one another.
Their checks still run on drafts, with their existing triggers and selection.

Reruns use separate groups so an old rerun cannot cancel current automatic
validation. Such reruns can continue after a newer push. Scheduled, manual,
post-release, and other non-PR runs remain independent. Publishing, the
Node/React unit producers, and the runtime conformance workflow keep their
existing concurrency. The legacy type producers remain in Static Quality.

Native cancellation uses arrival order, so a delayed original event can still
replace a newer run. A push excluded by a workflow's existing path or branch
filters cannot cancel that workflow's previous run. These are remaining limits,
not guarantees of validation. Cancelled or missing coverage must not be treated
as passing; no required gate is changed to hide a cancelled dependency.

## Required checks

The saved main ruleset listed `Intelligence runtime conformance`. Legacy
contexts depend on repository settings and existing workflow producers. Treat
Node/React unit results and Static Quality type results as potentially required,
and verify exact legacy contexts against the deployed settings before rollout.

The runtime gate is deliberately not draft-skipped. It validates the checked-out
PR merge tree against its base and head, or the merge-queue tree, with its
existing fail-closed scope rules. Independent test checks are not promoted to
required checks by this change. Their skipped draft results are **not evidence
of passing tests**, and must not be used to judge readiness.

Before making a deferred job required, introduce an always-running gate that
requires current validation of the applicable head/base tree. A skipped required
job can otherwise satisfy GitHub branch protection. This change does not alter
repository rules or add a cross-workflow status aggregator. Existing PRs need a
new qualifying event after adopting this workflow change; old results are not
retroactively invalidated.

Run the local regression suite with `pnpm nx run repo-scripts:test-draft-ci`.
It checks lifecycle conditions, concurrency, selection, dependencies, and the
required runtime gate. Ready lifecycle behavior must also be verified on an
authorized ready PR before relying on live rollout evidence.

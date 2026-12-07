# Renovate-driven upstream release integration

This fork tracks **published stable releases** of `sysadminsmedia/homebox`, not
upstream `main`. Renovate owns release discovery and draft PR creation. A small
trusted GitHub Actions job adds the actual release commits to that same PR.
Nothing merges, approves, releases, or deploys automatically.

## Flow

1. Hosted Mend Renovate reads `renovate.json` on the default branch and updates
   `.github/upstream-release.json`. Only this custom manager is enabled; this does
   not independently upgrade Go/npm/Docker dependencies. `forkProcessing` is
   explicitly enabled because this repository is a GitHub fork.
2. Each release gets a separate draft branch, such as
   `renovate/upstream-homebox-0.28.0`, targeting `nekok500/personal/main`.
3. **Personal checks** runs on the PR, including drafts. The initial
   **Upstream release guard** deliberately fails: a changed version number alone
   is not an imported release. Expensive backend/frontend checks wait for it.
4. On completion (including this expected initial failure), **Integrate Renovate
   upstream release** runs via `workflow_run` from the trusted default branch.
   It accepts only an open, same-repository PR authored by `renovate[bot]`, with
   the expected branch/base, a strict stable version, and a published release.
   Before first integration the PR must change **only** the regular JSON marker.
5. In a disposable Git repository, it merges the current downstream base and the
   exact release tag using normal merge commits. It runs no candidate scripts,
   dependency installations, hooks, tests, local actions, artifacts, or caches.
6. The **entire `.github/workflows` tree stays exactly as in the downstream base**,
   including file modes and deletions. Upstream publishing/privileged CI must not
   start running just because a release was imported. Workflow-only conflicts
   are intentionally resolved to the base; all other conflicts stop the run.
   Upstream CI changes need a separate reviewed downstream PR.
7. A short-lived, repository-scoped GitHub App token pushes the merge commits
   normally to the Renovate branch. Never force-push. Live PR head/base are
   checked again immediately before pushing; a stale run stops instead of
   overwriting edits. The App push triggers fresh PR checks.
8. Review source/dependency/migration changes and the sync comment. Require the
   guard and tests to pass. Mark ready, then **Create a merge commit**. Do not use
   squash or rebase: future checks rely on upstream Git ancestry. The existing
   personal Docker publisher may then run on the human-merged base branch.

Renovate intentionally sees the integration commits as edits by a different
Git author and stops modifying that branch. Do **not** add the sync author or
upstream authors to `gitIgnoredAuthors`; Renovate could otherwise overwrite the
imported history. `rebaseWhen: never` and per-version branch names reinforce this
ownership boundary. A newer release requires a new Renovate PR. The global PR
limit is one; resolve or close the current update before asking Renovate for the
next one. Closing an obsolete PR does not remove code from the base branch.

## One-time activation (administrator)

These files alone do not install an App, configure secrets, enable required
checks, or change GitHub repository settings.

1. Review and push this setup to `nekok500/personal/main`, the repository's
   current default branch. The earlier upstream merge `51e7a559` is already on
   GitHub (verified during implementation). Trusted automation must already exist
   on the base before Renovate opens update PRs. This automation setup has not
   been committed or pushed by the implementation agent. If bootstrapping
   through a setup PR, its first guard cannot load scripts/marker from the old
   base yet. Review the setup as trusted infrastructure and run the fixture and
   validator commands locally; do not create a general bypass for later update
   PRs. Enable required checks after this bootstrap reaches the default branch.
2. Install/enable [Mend Renovate](https://github.com/apps/renovate) for
   `nekok500/homebox`, and finish onboarding if requested. The official config
   validator is not proof that the hosted App is installed. App installation
   could not be verified with the current CLI credential.
3. Create a **separate GitHub App**, installed only for this repository, with:
   - Contents: read/write
   - Pull requests: read/write
   - Workflows: read/write
   - Metadata: read (implicit)

   No Actions administration, repository administration, package, or secret
   management permission is needed. Webhooks are not needed. Workflows write is
   needed because a merge preserves upstream history containing workflow-file
   commits even though the candidate's final workflow tree is unchanged.
4. Add repository Actions variable **`UPSTREAM_SYNC_APP_ID`** with that App ID.
5. Create an Actions environment named **`upstream-sync`**. Restrict deployment
   branches to **`nekok500/personal/main`**. Store the App private key as environment
   secret **`UPSTREAM_SYNC_APP_PRIVATE_KEY`**, not a repository-wide secret. Add
   required environment reviewers if desired (each sync then needs approval).
   The token-creation action revokes the installation token at job end.
6. Ensure Actions is enabled and these SHA-pinned actions are allowed. The writer
   uses `workflow_run`, not `pull_request_target`, so no target-event policy
   exemption is needed. Do not replace the scoped App with a broad personal PAT.
7. Protect `nekok500/personal/main` with required status checks:
   **Upstream release guard**, **Sync automation tests**, **Backend tests**, and
   **Frontend checks**. Select their exact names after the first checks run.
   Require the PR to be up to date before merge. Without repository rules these
   are advisory checks, and a maintainer could still merge a version-only PR.
   Enable merge commits and use them for every upstream sync PR; avoid bypasses.
8. Optionally run **Personal checks** manually once on the default branch, then
   use Renovate's Dependency Dashboard to request a check. There is no custom
   release polling schedule: hosted Renovate supplies discovery/scheduling.

### Current baseline

The marker starts at **`v0.27.1`**, already in local history. Local merge `51e7a559`
actually contains newer development commits through `4d19c9e4`; the marker is a
stable-release tracking baseline, **not a statement that the tree is identical
to v0.27.1**. A future release already present in Git history needs only the
tracking update, never a downgrade or reset. The guard verifies ancestry.

## Conflict recovery and retries

- A non-workflow conflict creates/updates one PR comment with the filenames,
  pushes nothing, and fails visibly. The existing draft remains version-only.
- Resolve the tag against the PR in a separate checkout, preserving personal
  changes and the base workflow tree. Commit a normal merge and push to that
  branch, then wait for all checks. The bot will recognize release ancestry and
  stop; it will not overwrite a manually integrated branch.
- To retry an API/permission/environment failure, run **Integrate Renovate
  upstream release** manually on the **default branch**, entering the open PR
  number. It revalidates the PR rather than trusting the input.
- If downstream moves after integration, keep/return the PR to draft and run the
  integration workflow manually. It merges the latest base with a normal push
  (never rewrites manual edits). If downstream workflow definitions changed,
  automation refuses the mismatch: merge the latest base manually, keeping that
  base's workflow tree, then rerun checks.
- If a branch receives unrelated changes before first integration, automatic
  integration refuses it. Review/remove those edits or manually integrate.
- The App may have pushed successfully before a subsequent comment API failure.
  Check the branch ancestry and new checks before retrying; retries are
  idempotent and never force-push.
- Do not trust a comment alone: **Upstream release guard** checks the actual
  release commit and current base ancestry. A tag that is moved later can make
  a rerun fail; review it rather than bypassing the guard.

## Security boundaries and limitations

`workflow_run` is privileged, so its job checks out only its own trusted
`github.sha` and ignores PR artifacts. Untrusted branch/tag strings are validated
and passed as process arguments, not shell expressions. Git credentials are
command-scoped, only sent to the downstream remote, and are not persisted.
Candidate code runs only in separate read-only hosted CI jobs, without the
`upstream-sync` environment or persisted checkout credentials. CI caches are
not shared with the writer. Upstream workflow updates are excluded by design.

Same-repository PRs can normally change GitHub workflow definitions, unlike
fork PRs. Therefore the writer refuses any candidate workflow-tree edits before
pushing, and asserts base-tree equality after merging. Keep the App private key
restricted to the protected environment. Existing or future downstream workflows
must not run candidate-controlled scripts with that environment/other secrets.
Manual workflow changes and repository rules remain administrator trust
boundaries; this automation cannot protect a maintainer deliberately bypassing
checks or enabling unrelated privileged workflows.

The marker guard is deliberately not a semantic conflict resolver. Tests cannot
prove production compatibility or safe database rollback. Back up production
data before deploying releases with schema changes.

## Local verification

No network, GitHub token, or changes to the real repository are required for the
fixtures. They use temporary local bare remotes and actual Git merges:

```sh
node --test scripts/upstream-sync.test.mjs
npx --yes --package renovate@45.17.0 -- renovate-config-validator --strict renovate.json
```

The fixtures cover stable tags, release API validation, PR identity, version-only
failure, imported ancestry, fork preservation, exact workflow-tree preservation,
conflict aborts, repeated runs, stale events, races and branch ownership guards.
The CLI `--apply` performs remote mutations and must **not** be used locally as a
validation command. To stop automation, disable the integration workflow and
Renovate's custom manager/App access; existing PRs remain for manual disposition.

References:
- [Renovate regex custom manager](https://docs.renovatebot.com/modules/manager/regex/)
- [GitHub Releases datasource](https://docs.renovatebot.com/modules/datasource/github-releases/)
- [Renovate gitIgnoredAuthors](https://docs.renovatebot.com/configuration-options/#gitignoredauthors)
- [GitHub privileged workflow guidance](https://docs.github.com/en/actions/reference/security/securely-using-pull_request_target)

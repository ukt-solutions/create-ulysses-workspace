---
paths:
  - "**/.claude/skills/**"
---

Activate this rule if the workspace creates PRs, watches CI runs, or interacts with releases from skills. Sibling to `work-item-tracking.md` (which covers issues); together they cover everything a workspace does against a code-hosting forge.

# Forge Operations

**Skills never call `gh` (or `glab`, or any forge CLI) inline for pull-request, release, or
workflow-run operations.** They go through the adapter at `.claude/skills/ulysses/scripts/forges/{type}.mjs`,
reached via `createForge()` from `.claude/skills/ulysses/scripts/forges/interface.mjs`.

The interface module is the source of truth for the available methods and their shapes —
read it when you need the API. The callers that ship — `task-pr.mjs`, which `/complete-work`
and `/migrate-sessions` hand their pull-request work to, and the `/release` skill — carry the
exact calls they make, so in practice you rarely need to look.

## Why

Switching code hosts becomes a `workspace.json` field plus one adapter file instead of a
sweep across every caller. Failure modes share typed errors — `PrNotFound`, `MergeRejected`,
`WorkflowNotFound`, `ReleaseNotFound`, and `ForgeUnavailable` and `MergeUnconfirmed` for a
forge that could not answer — instead of every callsite parsing stderr. And the adapter takes
an injectable `spawnFn`, so tests mock subprocesses rather than running them.

## Configuration

`workspace.json` → `workspace.forge`: `{ "type": "github" | "gitlab" }`. `type` names the adapter
module — `github.mjs` wraps `gh`, `gitlab.mjs` wraps `glab`; both implement the same method
surface. With no `type`, the adapter is picked from the target repo's host: gitlab.com (or the
configured `host`) selects GitLab, anything else stays GitHub — which is how one workspace can
mix GitHub and GitLab repos, each origin naming its own forge. Optional `repo` is the project
slug (`owner/name` on GitHub, `group/sub/project` at any depth on GitLab); unset or `"auto"`
resolves from the git `origin` remote. A self-managed GitLab sets `host` — glab receives it as
`GITLAB_HOST` (and `--hostname` on `glab api`), always, so an exported foreign `GITLAB_HOST`
never leaks in. One host per workspace: the origin-based selection recognizes gitlab.com plus
exactly this host, so a workspace spanning two self-managed instances can't be expressed. An
origin with an explicit non-default port keeps the port in its host, so `host` carries it too
(`gitlab.example.com:8443`); default ports drop (`github.com:443` reads as github.com). An SSH
origin may name a host alias from `~/.ssh/config` (`git@github-work:owner/repo.git`, the usual
way to keep several accounts on one machine): the alias's `HostName`, read with `ssh -G`, picks
the forge, and git keeps pushing through the alias and its key. An
absent `workspace.forge` is treated as `{ type: 'github' }`; setting it to `false` makes every
adapter method throw `FORGE_DISABLED`.

GitLab gaps, by design: `releaseCreate` with `generateNotes: true` throws `NOT_SUPPORTED` —
GitLab cannot generate notes from merged MRs, so callers (the `/release` skill does) assemble
the merged-MR list themselves and pass it as `notes` with `generateNotes: false`. Workflow runs
map onto pipelines: `workflowRunFind` ignores the workflow name (one pipeline per ref) and
`workflowRunWatch` polls instead of streaming, treating a `manual` job as still running —
approving it resumes the pipeline. `reviewDecision` is always empty, and `mergeStateStatus`
carries GitLab's `detailed_merge_status` vocabulary (`not_approvable`, `ci_still_running`, …),
not GitHub's — treat it as opaque rather than comparing GitHub strings. On either forge
`prMerge` reads the PR before it sends a merge, runs the merge command at most once, and re-reads
the PR after any failed call: a merge that landed counts, and one that cannot be confirmed throws
`MergeUnconfirmed`. Pass `base`, the branch the merge was approved for: a PR that targets another
one by then throws `BaseChanged`, and nothing is sent. On GitLab it also disables glab's auto-merge (which queues the merge behind a
passing pipeline and still exits 0) and verifies the MR actually landed, throwing `MergeRejected`
otherwise.

### Writing under another identity

By default every forge and tracker operation runs as whoever is logged in to `gh` or `glab`. Two
settings on `workspace.forge` and/or `workspace.tracker` name another identity to run as. `account`
picks one of the operator's own GitHub accounts. `writeIdentity` names a command that prints a token
for any identity (a GitHub App installation token, a bot account's token) and says how much of the
adapter runs under it. A block gives one of them, never both: they answer the same question.

#### One of several GitHub accounts: `account`

`gh` can be logged in to several GitHub accounts at once, but one of them is active at a time and
any session may switch it with `gh auth switch`. A workspace whose repos belong to another of them
fails with a 403 or a 404 for as long as that one is not active. `account` names the login the
workspace runs as. A GitHub login begins with a letter or a digit and goes on with letters, digits,
underscores and single hyphens, and it does not end in a hyphen: `octo-work`, or `alice_acme` as
GitHub Enterprise Managed Users spell theirs, with the enterprise's shortcode after the handle.

```json
"forge": { "type": "github", "account": "octo-work" },
"tracker": { "type": "github-issues", "repo": "acme/monorepo", "account": "octo-work" }
```

- It is shorthand for the second `writeIdentity` form below, `"all"`, with
  `"tokenCommand": ["gh", "auth", "token", "--user", "octo-work"]`. So everything said about `"all"`
  holds for it: every call the adapter makes to `gh`, and the task's own `git push`, run under that
  account's stored token.
- It is opt-in and never a global switch. `gh auth token --user` reads the token where `gh` keeps it
  for the account named. The active account stays what it was, and so does every other session and
  terminal on the machine.
- Each block sets its own. The tracker takes nothing from the forge, and a block without an
  `account` goes on running as the active account. `/maintenance` warns when the forge has one and
  a `github-issues` tracker has neither an `account` nor a `writeIdentity`.
- It is GitHub-only. On a GitLab block it is refused — in a mixed workspace, on each GitLab repo,
  since the repo's origin makes its block GitLab's — and `writeIdentity` with a `tokenCommand` is
  the way there. A value that is not a GitHub login, a token pasted where one goes included, an
  `account` beside a `writeIdentity`, and an `account` on a GitLab block each stop every operation
  of that adapter with an error naming the field. `/maintenance` reports them, from
  `workspace.json` alone: an `account` on a forge whose GitLab type only the origin gives passes
  the audit, and is refused when the forge is built.
- `gh` has to be installed, 2.40 or later, and logged in to the account on the machine
  (`gh auth login`). An account `gh` is not logged in as fails closed, with `gh`'s own message under
  the name of the setting: `workspace.forge.account: token command 'gh' failed with exit 1: … — the
  gh CLI must be installed, be version 2.40 or later, and be logged in to octo-work`.
- At each session start, when an `account` is set, the hook compares it with `gh`'s active account,
  read offline from `gh`'s config, and adds one line when they differ:

  ```
  gh's active account is octo-personal; this workspace runs as octo-work. Ulysses uses octo-work's token for its own calls and pushes, but a bare gh command here acts as octo-personal.
  ```

  That is a fact to work with, not a fault to fix. Ulysses's own calls and pushes already run as
  the workspace account. Anything else still uses the person's own `gh` or git credentials: a bare
  `gh` command acts as the active account, and a plain `git fetch` or `git pull` uses whatever key
  or credential helper the machine keeps for the remote. For git, an SSH host alias in
  `~/.ssh/config` that gives the repo the account's key covers them, as
  `git@github-work:owner/repo.git` does under "Configuration".

#### A token from a command: `writeIdentity`

A list is for a repo whose default branch requires an approving review. There a PR opened under
a person's account is one they cannot approve, so the operations that author content open
under the identity instead:

```json
"writeIdentity": { "tokenCommand": ["node", "tools/mint-token.mjs"], "operations": ["prCreate"] }
```

- `operations` defaults to `prCreate` for a forge and to `createIssue`, `comment` and
  `closeIssue` for a tracker. `prMerge` stays with the person unless it is listed. `claim` is
  refused, because it assigns the issue to whoever the CLI runs as, and that has to be the
  person.
- Each listed operation mints a fresh token for each call, so a short-lived one never expires
  partway through a task. Every other operation, the reads first of all, runs as the person.

`"all"` is for a workspace whose repos only the other identity can read, and it is what `account`
stands for. A list cannot help there: the reads that come before a write — finding the PR for a
branch, its checks and merge state, the linked issue — would run as the person and get a 404, so
`/complete-work` stops before it writes anything. Under `"all"` the identity is simply who the
workspace runs as:

```json
"writeIdentity": { "tokenCommand": ["node", "tools/mint-token.mjs"], "operations": "all" }
```

- Every method of the adapter that reaches `gh` or `glab` runs under the token, reads and
  writes alike, so "assigned to me" means the identity's issues. The formatters that only build
  a string from an id, such as `issueRef`, never reach a CLI and stay as they are.
- `claim` and `listAssignedToMe` ask the forge who the token belongs to (`gh api user`, or
  `glab api user`), and `/start-work` opens its issue picker with `listAssignedToMe`. So the
  token has to be able to read the user endpoint, as a bot's or a person account's can. A
  GitHub App installation token cannot, and with one of those those two calls fail closed: they
  stop with the CLI's error rather than assign or list as someone else.
- One token serves each adapter. It is minted on the adapter's first call and reused by every
  later one, so it lasts as long as the adapter does. `task-pr.mjs` builds an adapter per step,
  and a step is over in seconds — except a `--merge --wait`, which polls for as long as the
  wait lasts. A token that expires during such a wait fails the run on its next call; re-run
  once the checks have finished.
- The identity reaches git in one place only. `task-pr.mjs` hands the token to the task's own
  `git push`, in `GH_TOKEN` and `GH_ENTERPRISE_TOKEN`, and only for a GitHub repo. Even there
  only an https remote served by gh's credential helper honours them: an SSH remote keeps using
  its key and any other credential helper ignores the variables, so the push is then still the
  person's while the PR is the identity's. A GitLab repo's push stays the person's.
- Every other git command runs with the person's own git credentials, whatever `"all"` says:
  the best-effort fetch made when a task worktree is created, the fetch and rebase
  `/complete-work` runs on each task worktree, and the launcher's `git pull` after a merge.
  Someone with no access to the repo fails there, so the clone needs a way in of its own. For
  an SSH remote that is a remote alias in `~/.ssh/config` that gives the repo another
  account's key.
- The token travels in the push's environment, so the repo's own git hooks, `pre-push` among
  them, can see it.
- The direct `gh` calls listed under "Deliberate exceptions" below never reach an adapter, so
  they run as the active account whatever `writeIdentity` or `account` says.

`tokenCommand` is an argv array run without a shell, so on Windows a `.cmd` shim needs its
interpreter (`["node", "script.mjs"]`). It runs from the workspace root, the nearest folder
holding `workspace.json`. It must print only the token, and finish within 30 seconds. Give it
secrets through its environment or a file, not its arguments. It is an execution surface at the
trust level of a hook. The token reaches a child process only in its environment (`GH_TOKEN` and
`GH_ENTERPRISE_TOKEN`, or `GITLAB_TOKEN`), never in argv, a log or a file.

The token command fails closed. A command that fails, times out or prints nothing stops the
operation with its error, which begins with the setting the identity came from, such as
`workspace.tracker.writeIdentity`, and never carries the token or the command's output.
`task-pr.mjs` mints a token before its first push (`--create`) and
before its first merge (`--merge`), so a broken command stops a task before it is half-done. Never
work around a refusal by running the operation as yourself. Fix the command, or ask the person. A
malformed block stops every operation of that adapter, and `/maintenance` reports it.

## Deliberate exceptions — do not "fix" these

These stay as direct `gh` calls. Wrapping them would create a leaky abstraction, so leave them
alone:

- **Issue lifecycle** — issues, comments, labels and milestones belong to the tracker adapter.
  See `work-item-tracking.md`. The two abstractions are intentionally separate.
- **`/setup-tracker` repo configuration** — `gh repo view --json hasIssuesEnabled` and
  `gh api repos/{slug} -X PATCH -f has_issues=true` are GitHub-API-specific setup, not
  cross-cutting operations. GitLab projects have issues on by default, so its setup flow
  needs no equivalent check.
- **`gh repo view` as a remote-type probe** — a one-line capability check, not an operation.
- **`gh repo create`** — an interactive one-off when a workspace has no remote.
- **Manual recovery prose** — `gh run rerun`, `gh run view`, `gh release view` in `/release`
  guidance are for an operator at a terminal, not for skill code.

## Boundaries

The adapter covers the operations the template's skills actually perform, not every `gh`
capability. New operations land as additive interface methods, never by a skill going around
the adapter. Forge-native features — PR comments, review webhooks, branch protection — remain
UI and direct-CLI territory.

Workspaces predating `workspace.forge` keep working, since `createForge(undefined)` defaults to
GitHub. `/maintenance` surfaces a notice suggesting the explicit value.

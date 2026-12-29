---
name: workspace-init
description: First-time workspace initialization, or joining a workspace a teammate already initialized. Init clones repos, installs template components, extracts team knowledge from documentation sources and Claude chat history, activates rules, configures user identity — run once after scaffolding, whether by `npm create` or `--init`. Join (an initialized workspace you just cloned) sets up only this machine's per-user pieces — repos, user identity, CLAUDE.local.md.

# scope example (remove # to activate path-scoped loading):
# scope: repos/my-api/
---

# Workspace Init

Guided initialization for a newly scaffolded workspace. Clones repos, installs template components from the `.workspace-update/` payload, extracts team knowledge from documentation sources and prior Claude chat history, populates shared context, and configures the workspace for use.

Scripts are named by where the workspace holds them, `.claude/skills/ulysses/scripts/<name>.mjs`, never through the plugin-root variable. The Ulysses plugin is installed there before this skill can run — by `npm create` with the rest of the template, by `--init` from the payload — and this skill is read as a file: a fresh `--init` workspace is sent to the payload's copy, where nothing is substituted. Every command below resolves from the workspace root as written, so run it there.

Initialization runs once per workspace and ends by setting `workspace.initialized: true` in workspace.json. Every later person who clones that workspace runs this skill too — it detects the initialized workspace and runs the **join flow** instead, which sets up only the per-user, machine-local pieces.

## Choose the mode

`workspace.json` must exist; if it does not, report "No workspace.json found — this is not a workspace. Scaffold one with `npx @ulysses-ai/create-workspace@latest --init`." and stop.

Then decide from `workspace.initialized` and the `.workspace-update/` payload. `/workspace-init join` forces the join flow on an initialized workspace and skips the question below.

| `initialized` | `.workspace-update/` payload | Mode |
|---|---|---|
| not `true` | `"action": "init"` in `.manifest.json` | **Init** — the full flow below |
| not `true` | absent | Report "No update payload found. Run `npx @ulysses-ai/create-workspace@latest --init` to stage the template." and stop |
| `true` | `"action": "init"` | Warn "Workspace is already initialized. Did you mean to run `npx @ulysses-ai/create-workspace@latest --upgrade` instead?" Proceed with init only if the user explicitly confirms a re-initialization |
| `true` | any other payload | Report "A template update is staged — run /workspace-update." and stop |
| `true` | absent | **Join check** — see below |

**Join check.** Inspect this machine's per-user pieces:

- `repos/{name}` for each repo in `workspace.json`;
- `.claude/settings.local.json` with a `workspace.user` value;
- `CLAUDE.local.md` at the root;
- `workspace-context/team-member/{user}/` for that user.

If all are present, report "Workspace already initialized and this machine is set up. Use /workspace-update for template updates, or /maintenance to check integrity." and stop. If any is missing, run the **Join flow**.

## Join flow

A join sets up one person on one machine. It never touches tracked files, creates no branch and makes no commits — everything it writes is gitignored (`repos/`, `.claude/settings.local.json`, `CLAUDE.local.md`, the generated per-user index), apart from the git config of the workspace repo, where it registers the clones as remotes. It skips the template install, rule activation, knowledge extraction, tracker setup, root cleanup and the setup of the workspace's own remote: the teammate who initialized the workspace already did those, and their results arrived with the clone.

1. **Report what is missing** — one line per piece from the join check, and say this run is a join, not an init.
2. **User identity.** If `workspace.user` is unset, get the default from the team roster (`workspace.team`, gh:133):
   ```bash
   node .claude/skills/ulysses/scripts/team-roster.mjs --suggest --root .
   ```
   It prints a `suggestion` and its `source`. That is the roster member whose forge login or git email matches this machine. Failing that, it is the OS username, mapped to its owner when the roster lists it as an alias. Ask "What name should be used for your user-scoped context? [{suggestion}]". List the roster's `members`, with their names, and the existing `folders`, so a returning person picks the one that is theirs. If the answer is an alias, use its owner, and say so: an alias is exactly the second folder this check exists to prevent. The name must match `^[A-Za-z0-9_-]+$`. Write it to `.claude/settings.local.json`, merging into any existing content rather than replacing it:
   ```json
   { "workspace": { "user": "{name}" } }
   ```
   If the workspace has a roster (`roster: true`) and the name is not one of its members, this is a new team member. A join writes no tracked file, so it doesn't add them itself. Tell them to add themselves in their first change, with `node .claude/skills/ulysses/scripts/team-roster.mjs --add '{name}' --detect --root .` (pass `--name '{display name}'` too). The session-start hook reminds them until they do.
3. **Clone missing repos.** For each repo in `workspace.json` without `repos/{name}`: ask "Clone {name} from {remote}? [Y/n]", then `git clone -- '{remote}' 'repos/{name}'` (values go in single quotes, and a `'` inside a value is written `'\''`; the `--` keeps a remote that starts with `-` from being read as an option). If the entry names a `branch`, check that the clone is on it. A clone that fails (no access, wrong URL) is reported and skipped, never retried in a loop.

   With the clones in place — all of them, not only the ones this run made — register each on the workspace repo:
   ```bash
   node .claude/skills/ulysses/scripts/repo-remotes.mjs --root .
   ```
   Claude Code Desktop matches a pull request to a chat through the remotes of the chat's folders, and a chat runs at the workspace root, so each clone needs a `repo-{name}` remote there carrying its origin. Without one, a PR opened in a project repo is not matched to the chat. A remote made this way cannot be pushed to, and no fetch reaches it. Report the lines the script prints, and name any clone it reports as a conflict.

4. **Per-user folder.** If `workspace-context/team-member/{user}/` does not exist, create it. The generator in the next step builds an index only for folders that exist, so without it `CLAUDE.local.md` would import a missing file.
5. **CLAUDE.local.md.** Run:
   ```bash
   node .claude/skills/ulysses/scripts/generate-claude-local.mjs --root .
   ```
   It writes `CLAUDE.local.md` from `workspace.user` and regenerates the workspace-context indexes, including the per-user one. If it refuses because a `CLAUDE.local.md` with different content exists, show the difference and ask before re-running with `--force`.
6. **Report:**
   ```
   "Joined {workspace-name} as {user}.
   - Repos cloned: {list} (already present: {list}; failed: {list})
   - Repo remotes: {repo-{name} list, "added" or "already in place" for each}{; no remote for: {list}}
   - User identity: {set now | already set}
   - Team roster: {listed | not listed yet — add yourself in your first change | no roster}
   - CLAUDE.local.md: {written | unchanged}
   - Work lifecycle: task

   Restart Claude Code so CLAUDE.local.md and the hooks load, then run /start-work."
   ```

A join changes nothing the team shares, so there is nothing to push. The remotes are the one piece that every join has to redo: git config stays on the machine that wrote it, so a teammate's clone of the workspace arrives without them. The new team member's first tracked file lands through ordinary work — `/start-work`, a `/braindump`, or `/handoff`.

The rest of this skill is the **Init** flow.

## Branching

Workspace-init creates a branch for all its work. Record the default branch first (`git branch --show-current` before switching — usually `main`), then:
```bash
git checkout -b chore/workspace-init
```
All commits go on this branch. Step 17 merges the branch back into the default branch at the end — init must finish with every commit on the default branch, never stranded on the init branch (an unmerged init branch leaves `workspace.json` without `initialized: true` on the default branch, which blocks later `/workspace-update` runs). The granular per-step history stays on `chore/workspace-init` for review.

## Flow

### Step 1: Inventory

Scan the workspace for existing content that needs organizing:
- CLAUDE.md.bak — pre-existing CLAUDE.md (old config, rules, preferences)
- .mcp.json.bak, or a .mcp.json that differs from the payload's — external service configs
- Non-standard directories and files at root — anything not part of the template structure
- Existing auto-memory files in `~/.claude/projects/` for this project path
- Any files at workspace root that aren't the template's own: CLAUDE.md, workspace.json, .gitignore, .claudeignore, .mcp.json

Present the inventory as a table.

### Step 2: Read workspace.json and clone repos

Read `workspace.json` and list the configured repos.

For each repo in `workspace.json`:
- Check if `repos/{name}` already exists
- If missing: ask "Clone {name} from {remote}? [Y/n]"
- If confirmed: `git clone -- '{remote}' 'repos/{name}'`
- If exists: report "repos/{name} already present"

With the clones in place — all of them, not only the ones this step made — register each on the workspace repo:
```bash
node .claude/skills/ulysses/scripts/repo-remotes.mjs --root .
```
Claude Code Desktop matches a pull request to a chat through the remotes of the chat's folders, and a chat runs at the workspace root, so each clone needs a `repo-{name}` remote there carrying its origin. Without one, a PR opened in a project repo is not matched to the chat. A remote made this way cannot be pushed to, and no fetch reaches it. Report the lines the script prints, and name any clone it reports as a conflict. Step 16 asks for `origin` alone, because from here on the repo's list of remotes is never empty.

While workspace.json is open, note the work lifecycle — there is nothing to choose. New work always starts as a task: one tracker issue, one branch and one worktree per touched repo, with the chat at the workspace root. An older `workspace.json` may still carry `workspace.sessionModel` and `workspace.workSessionsDir`, the keys of the session lifecycle earlier template versions had: leave both as they are, since the first selects nothing and the second only names where leftover sessions sit. `work-sessions/` entries the workspace arrived with are such leftovers. Nothing resumes or completes them; `/migrate-sessions` inventories and drains them.

### Step 3: Identify documentation sources

Ask the user:

"Where does your project documentation live? (Select all that apply)"
- Notion pages (will need MCP access to extract)
- Confluence / wiki
- Markdown files in the repo
- Google Docs
- Claude chat history from prior sessions on this project
- Other: ___
- No external documentation

This determines whether documentation extraction is part of the plan.

**Important:** If the user indicates a source, ask: "Has any content already been extracted from this source? (e.g., rules or context files already pulled down from Notion)" Check `workspace-context/` and `.claude/rules/` for files that appear to contain extracted content. If content already exists from a source, mark it as "already extracted" and skip re-fetching unless the user explicitly wants a refresh.

### Step 4: Present the plan

Based on inventory, repos, and documentation sources, formulate a numbered plan. Present it before executing:

```
"Here's what I found and my proposed plan:

Step 1: ✓ Inventory (done — {N} items found)
Step 2: ✓ Repos cloned
Step 3: ✓ Documentation sources identified
Step 4: ✓ Plan (this step)
Step 5: Install template components from payload
Step 6: Activate optional rules
Step 7: Extract content from documentation sources
Step 8: Scan Claude chat history
Step 9: Preserve local preferences from CLAUDE.md.bak
Step 10: Create locked team knowledge
Step 11: Set up issue tracker
Step 12: Configure user identity and start the team roster
Step 13: Clean root directory
Step 14: Clean up payload and pre-migration artifacts
Step 15: Verify — self-contradiction check
Step 16: Set up workspace remote
Step 17: Mark initialized, report

Adjust this plan, reorder, skip steps, or add things?"
```

Adapt the plan to what was actually found. Only include relevant steps. Wait for user confirmation.

### Step 5: Install template components from payload

Read `.workspace-update/.manifest.json` to confirm this is an `"action": "init"` payload. **Capture the `templateVersion` now** — you'll need it for Step 17 after the payload is deleted.

How much this step has to do depends on how the workspace was scaffolded. `npm create` installs the whole template up front, so by the time you get here every file in the lists below is already present — the walk asks nothing and installs nothing. `--init` installs only what everything else depends on and leaves these to the step, so after it there is real work to do. Go through the lists either way; it is the same payload.

**The Ulysses plugin is already installed, and it is never offered file by file.** The skills, agents, hooks, scripts and lib the template ships are one plugin at `.claude/skills/ulysses/`, and a folder holding `.claude-plugin/plugin.json` loads as a Claude Code plugin only as a whole. `npm create` copies it with the rest of the template; `--init` copies it from the payload as one unit before this skill can run. If it is missing all the same — a workspace that reached this skill by another route — copy `.workspace-update/.claude/skills/ulysses/` to `.claude/skills/ulysses/` as one unit and say so. Never pick files out of it or ask about them one at a time: comparing the plugin against the template, file by file, is what a later `/workspace-update` is for.

What is left is what the workspace decides for itself, and each of those files is asked about:

1. **Rules** — `.workspace-update/.claude/rules/` to `.claude/rules/`:
   - List files in `.workspace-update/.claude/rules/`
   - If the file does not exist locally: "Install {file}? [Y/n]"
   - If the file exists locally and differs: "Template has {file} but you have a local version. Show diff? [y/N]" — let the user decide
   - If the file exists locally and matches: skip silently
   - Skip an optional rule that is already active. `{name}.md` is installed and the payload ships `{name}.md.skip`: the `npm create` prompts, or Step 6 of an earlier run of this skill, activated it. Do not install the `.skip` file beside it — Step 6 lists the rules that are still optional.
2. **Configs** — the files the workspace owns jointly with the template:
   - **`.claude/settings.json`** — Install the payload's when the workspace has none, after asking. Otherwise merge the payload settings into the existing file: preserve user-added settings, add missing entries.
   - **`.mcp.json`** — `--init` does not install it; the payload carries it. If no `.mcp.json` exists at the root, ask "Install .mcp.json from the template? [Y/n]" and copy the payload's. If one exists and matches the payload, skip silently. If one exists with different content, it is the workspace's own config: never replace it wholesale, which would drop its own MCP servers. Show the servers on each side and ask "Add the template's servers to your .mcp.json, or leave it as it is? [Y/n]" — add the ones it lacks and keep everything already there, or leave the file untouched.
   - **`.gitignore`** — Merge: add lines from payload not already present.
   - **`CLAUDE.md`** — Generate from `.workspace-update/CLAUDE.md.tmpl`, substituting `{{project-name}}` with the workspace name. If the existing CLAUDE.md has user-added content beyond the bootstrap template, preserve it.
   - **The code map, `CODEBASE.md` (optional)** — A map is read on every turn, so it is offered only for a repo large enough to pay for that. Check:
     ```bash
     node .claude/skills/ulysses/scripts/codebase-map.mjs --root . --check
     ```
     If no entry in `repos` has `qualifies: true` (300 or more tracked files), say "No repo is large enough to need a code map" and move on. Otherwise ask: "Generate a code map for {the qualifying repos}? It adds about {bytes} bytes to every session. [Y/n]". On yes, run `--write`. It writes `CODEBASE.md` from `git ls-files` and adds `@CODEBASE.md` to CLAUDE.md, so report the bytes it prints. On no, run `--decline`, which records the refusal so `/workspace-update` doesn't ask again:
     ```bash
     node .claude/skills/ulysses/scripts/codebase-map.mjs --root . --write
     node .claude/skills/ulysses/scripts/codebase-map.mjs --root . --decline
     ```

**Per-repo CLAUDE.md stubs:** For each repo in `workspace.json`, check if `repos/{repo}/CLAUDE.md` exists. If not, ask "Scaffold a CLAUDE.md for {repo}? [Y/n]". If yes, write a blank stub from `.workspace-update/repo-claude.md.tmpl`, substituting `{{repo-name}}` with the repo name. The stub body is comment text only — no workspace-specific content — and its `## Commands` section is where you will add repo-specific test, lint, and build commands.

**Write the template baseline** now that the components are installed, so future `/workspace-update` runs can tell template changes from local edits (three-way classification):
```bash
node .claude/skills/ulysses/scripts/classify-update.mjs --root . --write-baseline --payload .workspace-update
```
It hashes the payload's verbatim files — run it before Step 14 deletes the payload.

**Commit (if this step installed or changed anything):** `git commit -m "feat: install template components from payload"`. On a workspace made with `npm create` there is usually nothing to commit here.

### Step 6: Activate optional rules

List all `.md.skip` files in `.claude/rules/`:
- For each: ask "Activate {rule-name}? {brief description} [y/N]"
- If yes: rename `{name}.md.skip` to `{name}.md`
- If no: leave as-is

**Commit (if any activated):** `git commit -m "feat: activate selected optional rules"`

### Step 7: Extract content from documentation sources

For each documentation source identified in Step 3:

**Before fetching from any source, check if content was already extracted:**
- Scan `workspace-context/` and `.claude/rules/` for files that reference the source (e.g., files mentioning Notion page IDs, Confluence URLs, etc.)
- If found: "Content from {source} appears to already be in {files}. Skip re-fetching? [Y/n]"
- If the user confirms skip: move on to the next source
- If the user wants a refresh: proceed with extraction but note which files will be updated

For sources that need extraction:
- Check `.claude/skills/ulysses/recipes/` for relevant migration recipes
- Attempt to access the source (MCP tools, file reads, etc.)
- **Track access failures** — if a source is unreachable, note it but don't stop
- For rules/conventions found: write to `.claude/rules/{rule-name}.md`
- For project context/decisions: stage for Step 10 (locked knowledge)
- For handoffs/active work: write to `workspace-context/team-member/{user}/` as ephemeral

**Commit:** `git commit -m "feat: extract rules and context from documentation sources"`

### Step 8: Scan Claude chat history

Search for prior Claude Code conversation logs related to this project. Chat history lives in `~/.claude/projects/` organized by project path.

**Discovery:**
1. Identify the project path(s) that map to this workspace — check the current directory path and any known previous paths (from CLAUDE.md.bak or workspace config)
2. List available conversation logs:
   ```bash
   ls -la ~/.claude/projects/{project-path}/
   ```
3. Read conversation metadata to identify relevant sessions

**Build a processing manifest** before reading any content. Auto-compaction could happen at any point during this step, so the manifest ensures progress survives:

Write `workspace-scratchpad/chat-history-manifest.json`:
```json
{
  "projectPaths": ["{path1}", "{path2}"],
  "sessions": [
    { "id": "{session-id}", "path": "{file-path}", "status": "pending" },
    ...
  ],
  "synthesized": []
}
```

**Process each session:**
1. Read the session log
2. Extract: key decisions made, architectural choices, patterns established, unresolved questions, work in progress at the time
3. Update the manifest entry status to "processed"
4. Synthesize findings into shared context:
   - Decisions and architecture → stage for locked context (Step 10)
   - Work-in-progress context → `workspace-context/team-member/{user}/` as ephemeral handoffs
   - Patterns and conventions → candidate rules for `.claude/rules/`

Present a summary: "Found {N} prior sessions. Extracted {M} decisions, {K} handoffs, {P} convention candidates."

Let the user review and approve what gets kept.

**Commit:** `git commit -m "feat: synthesize context from Claude chat history"`

Remove the manifest after processing:
```bash
rm -f workspace-scratchpad/chat-history-manifest.json
```

### Step 9: Preserve local preferences

Read CLAUDE.md.bak for non-documentation content worth keeping:
- Local coding conventions → `.claude/rules/` (new rule files)
- Project-specific notes → `workspace-context/shared/locked/` or `workspace-context/team-member/{user}/`
- Repo paths → verify they match workspace.json

**Commit:** `git commit -m "feat: preserve local preferences as rules and context"`

### Step 10: Create locked team knowledge

Combine content from Steps 7, 8, 9, and existing auto-memory into locked context:
- For each piece of stable knowledge: write to `workspace-context/shared/locked/{topic}.md`
- Keep locked context lean — target <10KB total
- One topic per file, proper frontmatter
- Only lock what the team needs every session. Everything else is ephemeral.

**Commit:** `git commit -m "feat: create locked team knowledge"`

### Step 11: Set up issue tracker

Ask: "Want to link this workspace to an issue tracker? This enables atomic assignment for `/start-work` and real-time status across the team. (GitHub Issues recommended if your workspace repo is on GitHub.)"

- **Yes:** invoke `/setup-tracker` — it handles the full flow (pick backend, configure `workspace.json`, initialize labels, create milestones).
- **No:** skip. Tracking stays disabled; `/start-work` falls back to describe-the-work mode.

The user can run `/setup-tracker` anytime later. Work items live in the configured tracker from day one; the workspace keeps no local tracker file.

If you discovered candidate work items during earlier steps (bugs in braindumps, TODOs in chat history), surface them now as a list:

"Found {N} candidate work items during init. Once a tracker is configured, create issues for them via `/start-work` → 'Something new'? The list:
  - ..."

Do NOT batch-create issues automatically — the user should review and prune the list.

### Step 11.5: Configure MCP servers

MCP (Model Context Protocol) servers extend what Claude can do inside the workspace. The template ships with a Playwright MCP server entry in `.mcp.json` for browser automation and visual testing. Additional servers open up two particularly useful capabilities:

- **LSP symbol navigation** — a Language Server Protocol server gives Claude go-to-definition, find-all-references, and call-graph queries without false positives from text search. The right server depends on your language stack:
  - TypeScript / JavaScript: `typescript-language-server` (via `npx typescript-language-server --stdio`)
  - Python: `pylsp` (via `pip install python-lsp-server`)
  - Go, Rust, Java, and others: consult your language's LSP documentation.
- **Internal tool access** — if your team has internal APIs, databases, or services, an MCP server can expose them as tools Claude can call directly. The shape of an `mcpServers` entry in `.mcp.json`:

```json
{
  "mcpServers": {
    "my-lsp": {
      "command": "npx",
      "args": ["typescript-language-server", "--stdio"]
    }
  }
}
```

**This step is guidance only.** The right LSP server depends on your language; the right internal-tool server depends on what your team builds. Configure `.mcp.json` after init when you know what you need — there is no pressure to choose now. The file Step 5 installed carries the template's Playwright entry, and additional servers are additive.

### Step 12: Configure user identity and start the team roster

If `.claude/settings.local.json` already holds a `workspace.user`, it is the default. The interactive `npm create` scaffold asks for it and writes it. Otherwise run `node .claude/skills/ulysses/scripts/team-roster.mjs --suggest --root .` for the default. On a fresh workspace this is usually the OS username. If `workspace.json` arrived with a roster, it is whichever member's forge login or git email matches this machine. Ask: "What name should be used for your user-scoped context? [{default}]".
Save it to `.claude/settings.local.json`, keeping any other keys the file already has:
```json
{
  "workspace": {
    "user": "{name}"
  }
}
```

Then make the person initializing the first entry in the team roster (`workspace.json` → `workspace.team`). The roster is how later sessions tell that a teammate's name, forge login and git email belong to the same person, and notice when they drift apart. Ask "Start the team roster with you as its first member? [Y/n]". On yes:
```bash
node .claude/skills/ulysses/scripts/team-roster.mjs --add '{name}' --name '{git config user.name}' --detect --root .
```
`--detect` records this machine's forge login and git email. Leave out `--name` when git has no `user.name`. Each teammate adds their own entry in their first change after joining. On no, skip the roster: every roster check stays off until a team adds one.

**Commit (if the roster was started):** `git commit -m "feat: start the team roster" -- workspace.json`

### Step 13: Clean root directory

The workspace root holds only the template's own files: `CLAUDE.md`, `workspace.json`, `.gitignore`, `.claudeignore`, `.mcp.json`, the `CODEBASE.md` Step 5 may have generated, and the standard directories (`.claude/`, `workspace-context/`). The `repos/` and `workspace-scratchpad/` directories are lazy-created the first time something writes to them — they won't exist yet unless something already has. `.workspace-update/` is the payload Step 14 deletes; leave it where it is.

Move everything else to `workspace-scratchpad/unmigrated/`:

```bash
mkdir -p workspace-scratchpad/unmigrated
```

For each non-template item at root:
- Move to `workspace-scratchpad/unmigrated/{name}`
- This includes old directories, stray files, MCP data directories, IDE configs

Report: "Moved {N} items to workspace-scratchpad/unmigrated/: {list}."

**Commit (if anything was moved):** `git commit -m "chore: clean root — move non-template items to unmigrated"`

### Step 14: Clean up payload and pre-migration artifacts

- **Delete `.workspace-update/` directory entirely**
- **Remove any `@.workspace-update/` lines from CLAUDE.md**
- CLAUDE.md.bak → remove (content extracted)
- Any other pre-migration artifacts → clean up or move to unmigrated

`.mcp.json` stays where it is. Claude Code reads it from the root on every start, so moving it away would switch off the workspace's MCP servers: it is a config file the workspace owns once Step 5 installed it or added the template's servers to it, and a `.mcp.json` that pre-dates the scaffold is the workspace's own for the same reason. Only a backup such as `.mcp.json.bak` is a pre-migration artifact, and it goes to unmigrated.

**Commit:** `git commit -m "chore: clean up payload and pre-migration artifacts"`

### Step 15: Verify — self-contradiction check

Read EVERY created and activated file:
- Every `.claude/rules/*.md` (not .skip)
- Every `workspace-context/shared/locked/*.md`
- Every `workspace-context/team-member/{user}/*.md`

Check for:
- References to removed services or files
- References to `.workspace-update/` (should be gone)
- Contradictions between rules
- Stale template preamble text
- References to external sources as if still authoritative after migration

Fix ALL issues found. This step must not be rushed.

**Commit:** `git commit -m "fix: resolve self-contradictions from init"`

### Step 15.5: Build the context catalogs and CLAUDE.local.md

The canonical truths load as the generated rule `.claude/rules/canonical.md`, the root `CLAUDE.md` imports `workspace-context/index.md`, and `CLAUDE.local.md` imports this user's index. Nothing earlier in the flow writes them. Without them, the locked knowledge from Step 10 never reaches the main session, and the next session start reports "Setup incomplete". Create this user's folder if it is missing (`workspace-context/team-member/{user}/`), then run:

```bash
node .claude/skills/ulysses/scripts/generate-claude-local.mjs --root .
node .claude/skills/ulysses/scripts/build-workspace-context.mjs --write --root .
node .claude/skills/ulysses/scripts/build-workspace-context.mjs --check --root .
```

The first writes `CLAUDE.local.md` from `workspace.user` and regenerates the indexes, including the per-user one. The second writes the shared catalogs, and `--check` must then report them current. `CLAUDE.local.md` and the per-user index are gitignored. `canonical.md` and `index.md` are tracked.

If the second reports `"status": "blocked"`, a rule imported in an earlier step already sits at `.claude/rules/canonical.md`, which the builder never overwrites. Rename that rule and run it again.

**Commit:** `git add .claude/rules/canonical.md workspace-context/index.md`, then `git commit -m "chore: build the workspace-context catalogs" -- .claude/rules/canonical.md workspace-context/index.md`

### Step 16: Set up workspace remote

Check whether the workspace repo has an `origin` of its own:
```bash
git remote get-url origin
```
It prints the URL and exits 0 when `origin` exists, and exits non-zero when there is none. Only `origin` counts. Step 2 gave the repo a `repo-{name}` remote per project clone, so a list of its remotes is never empty by this point; those exist so Claude Code Desktop can match a pull request to a chat, and none of them is the workspace's own.

**If `origin` exists:** Report "Remote already configured: {url}" and skip to the next step.

**If there is no `origin` but a team workspace repo already exists** (e.g., a teammate already initialized and pushed):
- Ask: "Does a workspace repo already exist that you want to connect to? Provide the URL, or say 'create new'."
- If URL provided:
  ```bash
  git remote add origin '{url}'
  git fetch origin
  ```
  Then rebase the init branch onto the remote's main:
  ```bash
  git rebase origin/main
  ```
  If conflicts arise (e.g., workspace-context differs between your init and what's already committed), STOP and present them. These are legitimate merge decisions — your extracted content vs what your teammate committed. Help the user resolve each conflict:
  - For workspace-context files: the remote version likely has the teammate's extractions. Merge both perspectives or keep the more complete version.
  - For rules: if both sides activated different optional rules, keep both.
  - For CLAUDE.md: use the remote version (it's the established one), add any local customizations the user wants.

**If there is no `origin` and no team repo to connect to:**
- Detect the org from project repo remotes in workspace.json
- Ask: "Create workspace repo as `{org}/workspace-{project}`? Or provide a different name/URL."
- Create via `gh repo create '{org}/{name}' --private` and add as remote
- Do NOT push yet — Step 17 merges the init branch and pushes the default branch after the merge

### Step 17: Mark initialized, merge to the default branch, report

Update workspace.json:
- Set `initialized: true`
- Set `templateVersion` to the version captured from `.manifest.json` in Step 5

**Commit:** `git commit -m "chore: mark workspace as initialized"`

**Merge to the default branch.** Init is not finished while its commits live only on `chore/workspace-init` — an unmerged init branch leaves the default branch without `initialized: true`, which blocks later `/workspace-update` runs. Ask: "Merge chore/workspace-init into {default-branch} now? [Y/n]" and on yes:
```bash
git checkout '{default-branch}'
git merge --squash chore/workspace-init
git commit -m "chore: workspace initialization"
```
If `origin` is configured (Step 16), push the default branch (`git push origin '{default-branch}'`; use `--force-with-lease` only if the operator explicitly accepts rewritten history after a Step 16 rebase). The condition is `origin`, not "a remote": since Step 2 the repo has carried a `repo-{name}` remote per project clone, and none of those is the workspace's own, so with no `origin` there is nothing to push to. Keep `chore/workspace-init` — it carries the granular per-step history — unless the user asks for it to be deleted. If the user declines the merge, the final report must tell them exactly how to finish it themselves.

**Final report:**

```
"Workspace initialized. Restart Claude Code for all rules and hooks to take effect. Then run /start-work to begin.

Branch: chore/workspace-init (merged to {default-branch} as "chore: workspace initialization")

Summary:
- {N} repos cloned
- Repo remotes: {N} registered{; no remote for: {list}}
- {R} rules created/activated
- {P} template components installed
- {M} locked context files ({size}KB / 10KB target)
- {K} user context files
- {H} prior chat sessions scanned, {D} decisions extracted
- {L} items moved to workspace-scratchpad/unmigrated/
- {V} self-contradictions found and fixed
- Template version: {version}
- Remote: {status}
- Work lifecycle: task — new work starts with /start-work
- All init commits are on {default-branch}

Issues encountered:
- {list every expected behavior that failed}

If no issues: "No issues encountered."

Items in workspace-scratchpad/unmigrated/:
- {list each item with a one-line description}

If the merge was declined, replace the branch line with:
  Not merged yet — finish with:
    git checkout {default-branch}
    git merge --squash chore/workspace-init
    git commit -m 'chore: workspace initialization'
    git push origin {default-branch}
  (leave out the last line if Step 16 found or set no `origin`)

This session is done. Start a fresh Claude Code session and run /start-work to begin."
```

## Execution Rules

- Present the plan upfront. Don't ask permission at every micro-step.
- Execute confidently. Report after each major step completes.
- Commit after each major step — granular history on the branch.
- Ask the user only for decisions that require judgment.
- **Capture the `templateVersion` from `.manifest.json` early** (Step 5) before the payload is deleted in Step 14.
- **Root directory cleanliness is non-negotiable.** Non-template items go to unmigrated.
- **Every expected behavior that fails must be reported.**
- **Don't suggest starting work at the end.** Tell the user to restart Claude Code and run /start-work in a fresh session.
- The verification step (Step 15) is mandatory — read every file, check thoroughly.
- **Build manifests before long operations.** Chat history scanning (Step 8) can be interrupted by auto-compaction. Write a manifest to `workspace-scratchpad/` before starting so progress survives.
- **Never re-fetch content that already exists.** Always check workspace-context and rules for existing extractions before accessing external sources.
- This skill is idempotent — safe to run if interrupted and restarted.

## Notes
- One topic per file, proper frontmatter, coherent content
- Keep locked context under 10KB
- The branch allows the user to review, adjust, or redo individual steps before merging
- Documentation sources are first-class — always ask, always confirm access, always report failures
- Chat history scanning uses a manifest to survive auto-compaction
- **Launch point:** Launch `claude` from the workspace root. A chat started inside a project worktree (a task's `repos/{repo}/.claude/worktrees/{slug}/`) loads the workspace's `CLAUDE.md` and rules beside that repo's own, but not the context indexes and not the Ulysses plugin, so it has no workspace hooks, commands or agents. That is occasionally what you want for isolated, repo-only work; for normal work, stay at the root and reach worktrees by path.
- **Skills are on-demand, not pre-loaded:** Skills are invoked explicitly by name (`/skill-name`) when needed; they are not loaded at session start. The `.skip` mechanism in `.claude/rules/` provides the analogous progressive-disclosure pattern for rules — a `.md.skip` file is present but inactive; rename it to `.md` to activate, rename it back to deactivate. Step 6 of this skill walks through the activation choices.
- **`scope:` for path-scoped skills:** The `scope:` frontmatter field (shown as a commented-out example at the top of this file) restricts a skill so it activates only when the working directory is inside the declared path. Removing the `#` prefix from the example line turns this skill into a path-scoped skill — useful when you want a repo-specific skill available only from inside that repo's worktree.

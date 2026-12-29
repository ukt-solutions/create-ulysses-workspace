# New Team Member Guide

You have just joined a project that uses a Ulysses workspace. A teammate has already initialized it and pushed it; your job is to clone it, set up your own machine, and start working. This guide gets you there.

---

## Step 1: Clone the Workspace

Your team lead gives you the workspace repo URL. Clone it:

```bash
git clone git@github.com:team/team-workspace.git
cd team-workspace
```

You will see `CLAUDE.md`, `workspace.json`, `workspace-context/` and a `.claude/` directory holding the rules and the Ulysses plugin at `.claude/skills/ulysses/`. This is the workspace — it wraps your project repos with shared conventions. The project repos themselves are not in the clone; `repos/` is gitignored, because each person keeps their own clones. The join in the next step creates it.

## Step 2: Join

Open Claude Code at the workspace root and run the setup skill:

```bash
claude
```

```
/workspace-init
```

The commands come from the Ulysses plugin, which arrived with the clone and loads once the folder is trusted, so trust it if Claude Code asks. The plugin's session-start hook will already have told you that setup is incomplete. `/workspace-init` sees that the workspace is initialized and runs as a **join**: it sets up only what your machine is missing.

- **Your name**: used for your personal context folder, `workspace-context/team-member/{you}/`, and saved to `.claude/settings.local.json`. If the workspace keeps a team roster (`workspace.team` in `workspace.json`), the suggested name is the entry whose forge login or git email matches your machine. That way a returning teammate gets their existing folder, not a new one named after their OS username.
- **Project repos**: each repo listed in `workspace.json` is cloned into `repos/`, and registered as a `repo-{name}` remote on the workspace repo so that Claude Code Desktop can match a pull request in it to a chat you start here.
- **`CLAUDE.local.md`**: your personal prompt file, which loads your own context into every session.

All three are gitignored or local git config. A join changes nothing your teammates see, so there is nothing to commit or push. To force the join flow, run `/workspace-init join`.

If there is a roster and you are not in it yet, add yourself in your first change. The command records your name, forge login and git email, and you commit it like any other change:

```bash
node .claude/skills/ulysses/scripts/team-roster.mjs --add <you> --name "Your Name" --detect --root .
```

Until you do, the session-start hook reminds you at each launch. It also warns when your machine's name, git email or forge login belongs to someone else in the roster, and when your git email isn't one of the emails your entry records — the usual sign of a machine set to the wrong address, which would put your commits under an identity that isn't yours.

When it finishes, **restart Claude Code** so your `CLAUDE.local.md` and the hooks load.

After the join, `repos/` holds the project code:

```
repos/
├── frontend/
├── backend/
└── infrastructure/
```

These are normal git clones and stay on their default branch. Your work happens in worktrees that the workspace creates for you.

### Doing it by hand

If you would rather not use the skill, the join is five commands:

```bash
git clone <remote> repos/<name>          # once per repo in workspace.json
mkdir -p .claude workspace-context/team-member/<you>
echo '{"workspace":{"user":"<you>"}}' > .claude/settings.local.json
node .claude/skills/ulysses/scripts/generate-claude-local.mjs
claude
```

## Step 3: Get to Know the Workspace

Take a minute to look around. You do not need to memorize everything — it will make sense as you use it.

**`CLAUDE.md`** is the entry point. It lists the available skills (the `/commands` you can run) and imports the index of the team's knowledge.

**`workspace-context/shared/locked/`** holds your team's canonical knowledge. These files are loaded into every Claude conversation through the generated rule `.claude/rules/canonical.md`. Read them first — they tell you what the project is, which decisions are settled, and what is in focus.

**`workspace-context/shared/`** (the rest) holds working documents — braindumps, research, designs. Browse when you are curious; you do not need to read them all on day one.

**`workspace-context/team-member/{you}/`** is yours. Personal braindumps and handoffs written as files land here. Once they are tracked, they load only into your sessions. The ones you capture during a task go to that chat's drawer first, and completion asks what should move here.

**`.claude/rules/`** contains the behavioural rules Claude follows — git conventions, how to revise documents, when to push back. They apply automatically.

**`.claude/skills/ulysses/`** is the Ulysses plugin. It holds every command you run, with the hooks and the agents behind them. It is the template's, and `/workspace-update` keeps it current.

## Step 4: Start Your First Task

When you are ready to do actual work:

```
/start-work
```

You pick an issue from the team's tracker, or describe new work and it files one. You can also name the issue on the command line: `/start-work gh:42`. The workspace creates one branch and one worktree per repo the task touches, under `repos/{repo}/.claude/worktrees/{slug}/` (the branch name with `/` turned into `-`; `.claude/worktrees/{slug}/` when the task changes the workspace repo itself). Your chat stays at the workspace root and reaches the worktrees by path.

New work is always a task; nothing in `workspace.json` chooses. If the workspace still holds sessions from the lifecycle of earlier versions — work a teammate started under it — the session-start hook says so at launch. `/start-work` does not resume them; `/migrate-sessions` is how they are drained.

Either way, your work is isolated from everyone else's until it merges.

## Step 5: Capture as You Go

When you make a decision worth remembering — "we chose this approach because…" — capture it:

```
/braindump
```

Claude writes the reasoning down so it survives between conversations. `/handoff` captures where you are and what is next, so tomorrow's session picks up where today's stopped.

## Step 6: Finish

When the work is done:

```
/complete-work
```

Claude rebases, opens pull requests with a description of the change, merges once you approve, and closes the linked issue.

If you need to stop before the work is done, `/handoff` captures where you are. The task stays open on your chat's record with its worktrees in place, and `/start-work` on the same issue finds it again.

## You Are Set Up

The workspace handles the rest — hooks surface context when a session starts, skills guide you through each workflow, and `workspace-context/` keeps the team's knowledge in one place. Each skill explains what it is doing as it runs, so the conventions teach themselves as you use them.

## Where to Go Next

- [Chapter 1: What Is a Workspace](../chapters/01-what-is-a-workspace.md) — the workspace model, its layers, and why the root stays on main
- [Chapter 3: Workspace Context](../chapters/03-workspace-context.md) — how team knowledge is organized and where your work lands
- [Chapter 11: Behavioral Patterns](../chapters/11-behavioral-patterns.md) — the habits that make the workspace work well

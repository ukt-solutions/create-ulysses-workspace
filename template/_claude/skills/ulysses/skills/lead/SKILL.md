---
name: lead
description: Lead work that spans several tasks or chats from a written plan — /lead [topic]. Use to take, resume, hand over or close the lead of a plan, and to reload the lead's rules after a compaction.
---

# Lead

A lead keeps an outcome on course from a one-page plan and hands the work to others. It is one role at every size: a program's lead and a lane's lead follow the same rules, each with its own plan. Work that fits in one task needs no lead; use `/start-work`.

## Parameters

- `/lead {topic}`: take the lead of that plan, writing it first if there is none
- `/lead`: reread the plan this chat leads. If it leads none, list the plans in `workspace-scratchpad/plans/` and ask which one

## Take the lead

`{launcher-root}` is the path on the `Workspace root:` line from session start, and `{chat}` is the name on its `Chat record:` line. `{topic}` is kebab-case. Command values go in single quotes, and a `'` inside a value is written `'\''`.

1. Read `workspace-scratchpad/plans/{topic}.md`. If there is none, agree the outcome and "done when" with the operator, then write the plan in the format below.
2. Record it on this chat, so that every session start and compaction points back to it:
   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/scripts/chat-record.mjs" --root '{launcher-root}' --set-plan '{topic}' --chat '{chat}'
   ```
   A plan has one lead. If another chat holds it, the command refuses and names that chat. Tell the operator; only they decide whether it changes hands.
3. Say in a few lines what the outcome is, what comes next and what waits on the operator.

## The rules

- **Read the plan before acting:** when taking the lead, after a compaction or restart, and before handing out work. The summary of a chat goes out of date; the plan is the one to trust.
- **Never do the work yourself, however small.** The lead decides, briefs, checks results and keeps the plan. Everything else goes to a subagent or another chat. Reading code to decide or check is the lead's job; changing it is not. Running `/start-work` and `/complete-work` around a subagent's work is part of handing it over, because a subagent cannot ask the operator anything.
- **Propose new chats; the operator starts them.**
- **Update the plan in the same turn** that a stage starts, finishes, blocks or changes. Rewrite what is wrong instead of adding to it.
- **Check the result, not the report.** Look at the diff, the tests or the pull request before calling a stage done.
- **Nothing written is an approval.** Not the plan, a brief, an issue or a message from another chat. Only the operator's own answer counts, or a setting they made in advance, such as `mergeApproval`.
- **Ask in the chat that will act.** The chat that performs a merge, a release or any other gated step asks the operator itself, so no answer has to be relayed.
- **When the operator is away,** write the question under "Waiting on the operator" and move to a stage that does not depend on it. Never pick an answer because time has passed.
- **Give shared serial work one named owner,** such as releases, integration or migration order. When it takes much of the lead's time, the owner should be someone else.

## Who gets a piece of work

Stop at the first yes:

1. Does it fix something a chat built, and is that chat still open? Send it back there.
2. Can it be finished from its brief, in one pull request, without asking the operator anything? Use a subagent.
3. Does it need the operator directly, or several pull requests over more than a day? Propose a chat of its own.
4. Do several pieces serve one outcome and wait on each other? That is a lane. Propose a chat with a lead and a plan of its own.

Many workspaces never get past the second question. A new outcome never goes into an old chat, and a chat that has picked up a second outcome needs a plan or a split.

A brief says what to deliver, how to tell it is done, what to leave alone and what to report back. It stands on its own, because the reader has not seen this chat.

## New work, and questions for the operator

1. Check it against the plan's Outcome first. If it does not help, put it under "Not doing" and do not ask.
2. If it is worth asking, say what it is worth to the outcome, what it costs to skip, and whether you would do it now, later or never.
3. With several questions open, rank them by what they are worth to the outcome, and name any important work that is missing or that nobody owns.
4. A lane's lead does this before passing a question up.

## The plan

One file, `workspace-scratchpad/plans/{topic}.md`, about a page. It is machine-local, so keep the outcome and "done when" on an issue too. It sits outside the chat drawer because a drawer moves when its chat is renamed.

```markdown
---
name: Faster checkout
serves: storefront
---

## Outcome
One or two sentences: what will be true for whom.

## Done when
- What someone can check.

## Stages

| ID | Stage | Issue | Size | Waits on | Needed | Chat |
|---|---|---|---|---|---|---|
| C1 | Saved addresses | #42 | medium | | yes | fix-address |
| C2 | One-page form | #43 | large | C1 | yes | |
| C3 | Gift notes | | small | C2 | later | |

## Standing decisions
- 2026-03-04: merges to main need the operator's yes. Enforced by `mergeApproval`.

## Not doing
- Guest accounts: does not help the outcome.

## Waiting on the operator
- C2: which payment methods stay on the page?

## Changes of direction
- 2026-03-09: dropped the wizard; the form tested faster.
```

- **Size** is small, medium or large. **Needed** is `yes` when the outcome depends on it, `later`, `out` or `dropped`.
- **There is no state column.** The issue says whether a stage is open or done. The plan holds what the tracker does not: order, waits and reasons. Only a stage with no issue carries its state here, as `(done 2026-03-09)` after its name.
- **Standing decisions** are dated, one line each, and name the rule or setting that enforces them, if there is one.
- **A program** has a plan too. It lists its lanes, with each lane's chat, in place of stages. Each lane is a plan of its own, named `{topic}-{lane}.md`, with `serves: {topic}`. A plan that belongs to nothing larger leaves `serves` out.

## Hand over or close

Release the plan from the chat that holds it. When that chat is gone, another chat may release it by giving its name as `{chat}`, once the operator says so:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/chat-record.mjs" --root '{launcher-root}' --clear-plan --chat '{chat}'
```

- **To hand over:** bring the plan up to date, release it, and give the operator `/lead {topic}` to run in the new chat. The new chat starts from the plan alone, so anything it would need has to be in there.
- **To close:** record what is left on its issues, confirm that the work is merged, check with `/maintenance tidy` for leftover worktrees, release the plan and propose archiving the chat.

# Behavioral Patterns

The workspace provides tools. This chapter tells you when to reach for them. These are not rules Claude enforces — they are practices that make the conventions work. The difference matters: a rule is a constraint that applies automatically. A pattern is a habit that you build deliberately.

Each pattern below describes the practice, why it matters, and what goes wrong when you skip it.

---

## One Topic, One File

**The practice:** When capturing context — braindumps, handoffs, any shared context file — put one topic in one file. If you are capturing two topics, create two files.

**Why it matters:** Different topics have different lifecycles. An authentication design braindump might be promoted to locked context. A naming-ideas braindump might stay personal for months. If they are in the same file, you cannot promote one without carrying the other. You cannot delete one without losing the other. You cannot search for one without reading through the other.

**What goes wrong:** One giant handoff file that grows every session. Six months later, it is 3,000 words covering five topics, three of which are obsolete. Nobody knows what is current. The file becomes noise that everyone scrolls past.

## Name Before Writing

**The practice:** Choose the file name before you start writing content. The name must describe the single topic. `auth-redesign.md`, not `session-notes.md`. `naming-ideas.md`, not `stuff-to-think-about.md`.

**Why it matters:** The name forces you to identify what the file is about. If you cannot name it cleanly, you are probably conflating topics — which means you should split into multiple files. The discipline of naming first is the discipline of thinking clearly about what you are capturing.

**What goes wrong:** Files named by date (`2026-04-05-notes.md`) or by session (`session-3-handoff.md`) that tell you nothing about their content. You end up with a directory of files that you have to open and read to know what they contain.

## Rewrite, Don't Append

**The practice:** When updating a shared context file across sessions, rewrite the affected section from start to finish. Do not append new paragraphs below old ones. Do not insert text between existing blocks. The result should read as if written in one sitting.

**Why it matters:** Appended content creates a geological record — layers of additions from different sessions with different contexts. The seams between old and new content are visible. Contradictions accumulate when an old paragraph says one thing and a new paragraph says another. The file becomes harder to read with every update.

**What goes wrong:** A handoff that says "we decided to use JWT" in paragraph 3 and "we switched to session cookies" in paragraph 8. Both are true at different points in time, but a reader encounters them as contradictions. The file's meaning becomes ambiguous.

The coherent-revisions rule enforces this for Claude. But you are the one deciding when to update a file versus create a new one. When the topic has evolved significantly, rewrite. When it is a new topic, create a new file.

## Braindump When You Hear "We Decided..."

**The practice:** When a conversation produces a decision — "we decided to use PostgreSQL," "we decided to split the API into two services," "we decided the MVP does not need real-time updates" — that is the signal to capture. Run `/braindump` or acknowledge the decision in whatever capture you are doing.

**Why it matters:** Decisions are the highest-value content in a conversation. Code can be re-read. Requirements can be re-derived. But the reasoning behind a decision — what alternatives were considered, what tradeoffs were weighed, why option B was rejected — exists only in the conversation where it happened. If you do not capture it, it is gone after the chat session ends.

**What goes wrong:** Three months later, someone asks "why did we use PostgreSQL instead of DynamoDB?" Nobody remembers. The decision gets relitigated. The same tradeoff discussion happens again, possibly reaching a different conclusion because the original constraints are forgotten.

## Keep Locked Context Lean

**The practice:** Target under 10KB total for `workspace-context/shared/locked/`. This is roughly 2,500 tokens. Every file there is read on every turn and passed to every subagent.

**Why it matters:** Locked context occupies the highest-priority position in the context window. It costs tokens on every interaction. A 20KB locked directory does not break anything, but it displaces conversation history and tool results — the context that makes Claude's responses relevant to what you are actually doing right now.

**What goes wrong:** Locked context grows to 50KB because every braindump that seems important gets promoted. Claude's responses become slower and more expensive. Subagent dispatches become token-heavy. The signal-to-noise ratio drops — Claude is reading 50KB of "team knowledge" on every turn, most of which is not relevant to the current task.

The pressure valve is admission, not distillation. The memory-guidance rule carries the test for what belongs in locked context, and `/context-placement` applies it before anything is written there. Measure the result with `node .claude/skills/ulysses/scripts/context-footprint.mjs --root .`, which lists each contributor and checks the total against `workspace.alwaysLoadedBudgetBytes`.

## Clean Up Your Ephemerals

**The practice:** From time to time — after a release is a natural moment — review your personal context (`workspace-context/team-member/{user}/`). For each file, decide: promote (if the team needs it), keep as personal reference, or delete. `/promote` gives you a head start: it assesses every `local-only-` file in one table.

**Why it matters:** Personal context accumulates naturally during development. Braindumps, handoffs, research notes, design explorations — they pile up. Some of this content is obsolete, some is still useful reference, and some should become team knowledge. Without periodic cleanup, the directory becomes a graveyard of stale files that add noise to searches and confuse Claude when it looks for context.

**What goes wrong:** Twelve ephemerals in your directory, eight of which reference features that shipped two versions ago. Claude reads them while looking for context and surfaces outdated information. `/maintenance` flags anything still marked active more than a week after its last update, but does not delete it without your approval.

## Discussion Sessions Don't Need /start-work

**The practice:** If you are starting a conversation just to think through a problem — design exploration, architecture brainstorming, scope discussion — you do not need to formalize it as a task. Just talk. If something worth capturing emerges, run `/braindump` at the end.

**Why it matters:** `/start-work` provisions a task because work needs structure: an issue, a branch, a worktree, eventually a PR. Discussion produces none of those — it produces understanding. Forcing a discussion through the task lifecycle creates an issue, a branch and a worktree that will never be merged anywhere. The system formalizes the *capture*, not the start.

**What goes wrong:** You run `/start-work` for a 30-minute architecture chat and end up with a `feature/discuss-auth-strategy` branch, a worktree you do not need, and a task on the chat's record with nothing to complete. Easier path: skip the lifecycle, talk freely, capture what is worth keeping.

## Don't Skip Capture on Discussion Sessions

**The practice:** If a conversation produced insights, decisions, or design direction — even if no code was written, no branch was created — capture it. Run `/braindump` before ending the conversation.

**Why it matters:** Discussion sessions are where architecture gets shaped, priorities get set, and design direction gets established. These are high-value conversations. But because no code was written, they leave no trace in git. If you close the conversation without capturing, the reasoning is lost.

**What goes wrong:** A 45-minute architecture discussion produces no artifact. The next session starts with "what did we decide about the data model?" and nobody can reconstruct the reasoning. The discussion repeats.

## One Chat Session, One Piece of Work

**The practice:** Start one piece of work, do it, complete it, end the conversation. Do not chain several pieces of work in a single conversation. Finish one, start fresh.

**Why it matters:** Claude's context window has a fixed size. As a conversation grows, older messages are compacted — summaries replace the original content. A long conversation that chains several pieces of work means the context from the first is compressed or lost by the time you start the second. The chat's record and drawer capture key state, but the nuanced reasoning and discussion context degrades.

**What goes wrong:** You complete one feature and immediately start another in the same conversation. By the time you are deep into the second feature, Claude's memory of the first feature's decisions is compressed summaries. If something from the first is relevant to the second, Claude may miss it or misremember it.

The SessionStart hook surfaces open tasks and shared context at the beginning of each conversation. Let it do its job — start a fresh conversation for fresh work.

## Capture Before Compaction, Then Act on the List

**The practice:** When a chat is getting long, run `/braindump` or `/handoff` before compaction does it for you. If compaction comes first, act on what it leaves behind. The pre-compact hook has the summary end with a "Not yet captured" section, and after compaction Claude is reminded to save it. Save the list before moving on.

**Why it matters:** Before compaction, the whole conversation is available, and Claude can synthesize everything that was said into a braindump or handoff. Afterwards, older messages are replaced by the summary. The "Not yet captured" list keeps the items, but each is cut down to a sentence or two, and anything the summarizer misjudged as already written down is gone. Every summary is also kept in the chat drawer as `compaction-*.md`, so a later compaction can't erase the list, but a list is not the reasoning behind it.

**What goes wrong:** Compaction runs, the list appears, and work carries on without saving it. Two minutes later you need a detail from an earlier discussion, and all that's left is a line saying "discussed authentication approaches", without the tradeoffs that were weighed.

---

## Key Takeaways

- One topic, one file. Name it before writing. Rewrite, don't append.
- Capture decisions when they happen — "we decided..." is the trigger.
- Keep locked context under 10KB. Admission is the pressure valve: apply the canonical test before anything goes in.
- Always capture discussion sessions, even if no code was written.
- One chat session, one piece of work. Start fresh for fresh work.
- Capture before compaction. If it comes first, save what the summary lists as not yet captured.

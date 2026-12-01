// The values the ulysses hooks module keeps in $.state, by name. `claude
// plugin validate` holds every $.state key the module uses to this contract.

/** One task of this chat, as the band above the prompt draws it. */
export type TaskRow = {
  /** The tracker issue, adapter-prefixed (`gh:199`), or null for a task without one. */
  workItem: string | null
  branch: string
  /** The repos the branch has a worktree in, `.` for the workspace repo. */
  repos: string[]
  /** "PR #187 open, checks 3/3", or null when no PR is open or gh cannot say. */
  pr: string | null
}

declare module 'claude-code' {
  interface PluginState {
    ulysses: { tasks: TaskRow[] }
  }
}

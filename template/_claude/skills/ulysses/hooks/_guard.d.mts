// Types for _guard.mjs, which the hooks module imports.
export function isTaskWorktreePath(root: string, file: string | null): boolean
export function rootIsTaskWorktree(root: string): boolean
export function isLauncherPath(root: string, file: string, scratch: string): boolean
export function launcherRepo(root: string, repo: string, scratch: string): 'clone' | 'launcher' | null

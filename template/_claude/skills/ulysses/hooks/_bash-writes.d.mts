// Types for _bash-writes.mjs, which the hooks module imports.
export function stripHeredocs(command: string): string
export function segments(command: string): string[]
export function bashWrites(
  command: string,
  cwd: string,
  env: { home: string; exists: (path: string) => boolean | Promise<boolean> },
): Promise<{ paths: string[]; repos: string[] }>

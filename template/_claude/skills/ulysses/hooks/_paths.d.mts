// Types for _paths.mjs, which the hooks module imports.
export function isAbsolutePath(p: string): boolean
export function fold(p: string): string
export function joinPath(base: string, p: string): string
export function inside(root: string, file: string): string | null

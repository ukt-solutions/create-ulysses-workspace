// Types for _update-notice.mjs, which the hooks module imports.
export function chatStartedAt(head: string): number
export function updateNotice(args: { manifest: unknown; config: unknown; chatStartedAt: number }): string

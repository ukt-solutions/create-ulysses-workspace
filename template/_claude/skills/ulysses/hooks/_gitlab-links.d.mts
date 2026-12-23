// Types for _gitlab-links.mjs, which the hooks module imports.
export type GitlabLink = {
  /** Host, project, kind and number: the same item under any spelling of its address. */
  key: string
  url: string
  host: string
  project: string
  kind: 'mr' | 'ticket'
  number: string
  /** `group/api!12` for a merge request, `group/api#7` for a ticket. */
  label: string
}
export type GitlabPreview = {
  title: string
  state: 'open' | 'draft' | 'merged' | 'closed'
  author: string
  /** Epoch milliseconds, NaN when unknown. */
  createdAt: number
  /** "+5 −2 · 3 files"; null for a ticket. */
  changes: string | null
  /** Pipeline, approvals and unresolved threads, those there are. */
  status: string[]
  /** A ticket's assignees and labels, or null. */
  people: string | null
}
export const LINKS_PER_QUERY: number
export function gitlabHosts(config: unknown): string[]
export function findLinks(text: string, hosts: string[]): GitlabLink[]
export function previewQuery(links: GitlabLink[], options?: { approvals?: boolean }): string
export function lacksApprovals(output: string): boolean
export function readPreviews(links: GitlabLink[], stdout: string): (GitlabPreview | null)[]
export function age(then: number, now: number): string
export function previewText(text: string, previewOf: (key: string) => GitlabPreview | null | undefined): string

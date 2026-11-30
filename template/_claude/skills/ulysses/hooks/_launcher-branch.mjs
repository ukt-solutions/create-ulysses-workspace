// Whether the workspace repo sits on its default branch with an origin to
// land work through — the state in which a commit at the launcher is a
// commit on main (gh:245). A workspace with no origin commits its updates in
// place (/workspace-update's one sanctioned launcher commit), and one on
// another branch (/workspace-init's chore/workspace-init) is mid-setup.
//
// git is spawned with an argument array, never through a shell. It lives
// apart from repo-write-detection.mjs, which only reads command text.

import { spawnSync } from 'node:child_process';

export function launcherOnDefaultBranch(root) {
  const git = (...args) => spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  if (git('remote', 'get-url', 'origin').status !== 0) return false;
  const head = git('symbolic-ref', '--quiet', '--short', 'HEAD').stdout.trim();
  const remoteHead = git('symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD').stdout.trim().replace(/^origin\//, '');
  return head !== '' && head === (remoteHead || 'main');
}

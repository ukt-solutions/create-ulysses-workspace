// What the CLI says once it has installed the Ulysses plugin: the last thing
// --init prints (lib/init.mjs), and the last thing the interactive scaffold
// prints (bin/create.mjs). Importing the module does nothing.
//
// Claude Code loads a project's skills-dir plugin only under the workspace
// folder's own trust record. A workspace that is not a git repository of its
// own — a directory --init has just filled — is covered by a parent folder's
// trust instead: Claude Code asks for nothing, and the workspace opens with
// CLAUDE.md and the rules loaded and the plugin left out. None of Ulysses's
// commands, hooks or agents exists, and nothing says why, because nothing
// inside the plugin runs to say it (gh:267). The CLI can, after the next
// steps.
//
// Two or three lines, each within 80 columns, like the usage text: a longer
// note wraps into a block that reads as boilerplate.

export const PLUGIN_TRUST_NOTE = [
  "  The Ulysses plugin needs this workspace folder's own trust. A trusted parent",
  '  folder is not enough; Claude Code does not ask. If /start-work is unknown,',
  "  check `claude plugin list` and the installation docs' troubleshooting steps.",
].join('\n');

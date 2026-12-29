// How bin/create.mjs reads its command line. Importing the module does
// nothing: it reads no file and starts nothing.

// Every flag bin/create.mjs acts on, and no other. An argument that starts
// with a dash and is not listed here ends the run with the usage. --migrate
// is deprecated and refuses to run, but with a message of its own.
export const KNOWN_FLAGS = [
  '--init', '--upgrade', '--migrate', '--allow-downgrade',
  '--help', '-h', '--version', '-v',
];

// What a command line asks for. `argv` is process.argv.slice(2). A flag is
// matched whole — `--helper` is unknown, not a call for help — and an
// argument with no leading dash is a positional value, never a flag.
export function parseCliArgs(argv) {
  const given = argv.filter((arg) => KNOWN_FLAGS.includes(arg));
  return {
    help: given.includes('--help') || given.includes('-h'),
    version: given.includes('--version') || given.includes('-v'),
    unknownFlags: argv.filter((arg) => arg.startsWith('-') && !KNOWN_FLAGS.includes(arg)),
  };
}

// The usage, printed by --help and after an unknown flag. One command per
// mode, its description under it: beside the full npx command, a
// description would not fit an 80-column terminal.
export function usageText() {
  const run = 'npx @ulysses-ai/create-workspace@latest';
  return [
    'Usage:',
    `  ${run}`,
    '    Interactive scaffold: asks a few questions, then creates the new workspace',
    `  ${run} --init [dir]`,
    '    Fresh install around what is in dir (the current directory if omitted)',
    `  ${run} --upgrade [dir] [--allow-downgrade]`,
    '    Apply template updates to an existing workspace',
    '    --allow-downgrade lets the update come from an older template',
    `  ${run} --help`,
    '    Print usage and exit',
    `  ${run} --version`,
    '    Print the CLI version and exit',
    '',
    'npm create @ulysses-ai/workspace@latest is the interactive form.',
  ].join('\n');
}

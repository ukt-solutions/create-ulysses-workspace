// The --help of the plugin's scripts (gh:305).
//
// A script that takes arguments keeps its usage in its header comment: a
// `Usage:` line, then the command lines under it, indented. Asked for help,
// it prints that block and nothing else runs, so the usage is written once,
// beside the code it describes, and there is no second copy to drift.
//
// A script asks before it parses anything, where it decides whether it is the
// main module:
//
//   if (isMainModule(import.meta.url)) {
//     try {
//       if (wantsHelp(process.argv)) printUsage(import.meta.url);
//       else main();
//     } catch (err) { ... }
//   }
//
// Importing the module does nothing: it reads no file and starts nothing.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Whether a command line asks for help: --help or -h anywhere in `argv`,
// which is a script's process.argv or its arguments alone. Both are matched
// whole and win wherever they stand: with either on the line a script runs
// nothing else. A look-alike such as --helper is not a request; it reaches
// the script's own parser as the unknown argument it is.
export function wantsHelp(argv) {
  return argv.includes('--help') || argv.includes('-h');
}

// A comment line of a header — `// ...`, or the ` * ...` of a block comment
// — and the text after its prefix; and the one a Usage block opens with.
const COMMENT = /^\s*(?:\/\/|\*)(.*)$/;
const OPENS_USAGE = /^\s*(?:\/\/|\*)\s*Usage\b/;

// The Usage block of a script's source without its comment prefixes: the
// first comment line to open with "Usage", then each comment line under it
// that is indented or blank, up to the first line of prose. Null when the
// file has none.
export function usageIn(source) {
  const lines = source.split(/\r?\n/);
  const start = lines.findIndex((line) => OPENS_USAGE.test(line));
  if (start === -1) return null;
  const block = [];
  for (const line of lines.slice(start + 1)) {
    const match = COMMENT.exec(line);
    if (!match || (match[1].trim() !== '' && !/^\s{2,}\S/.test(match[1]))) break;
    block.push(match[1]);
  }
  while (block.length > 0 && block[block.length - 1].trim() === '') block.pop();
  return [lines[start].replace(/^\s*(?:\/\/|\*)\s?/, ''), ...block].join('\n');
}

// Print the usage of the script at `scriptUrl`, its import.meta.url. The
// script's own source is the only file read: --help writes nothing, starts
// no other program and looks at no workspace.
export function printUsage(scriptUrl) {
  const usage = usageIn(readFileSync(fileURLToPath(scriptUrl), 'utf8'));
  if (usage === null) throw new Error('no Usage block in the header comment');
  process.stdout.write(`${usage}\n`);
}

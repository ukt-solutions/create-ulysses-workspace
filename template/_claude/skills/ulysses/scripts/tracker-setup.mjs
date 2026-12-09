#!/usr/bin/env node
// Tracker setup actions for /setup-tracker (gh:231): the labels, starter
// milestones and starter epics a newly configured tracker gets, through the
// same adapter every skill uses.
//
// The skill used to run these as `node --input-type=module -e "…"` programs.
// Those break on Windows: cmd.exe and PowerShell 5.1 do not pass the quoting
// through intact, and a `C:\…` path substituted into the program becomes
// broken JavaScript escapes. A script with flags has neither problem.
//
// Usage:
//   node tracker-setup.mjs --root <launcher>
//        [--labels]
//        [--milestone <title> [--description <text>]] ...
//        [--epic <name> [--description <text>]] ...
//        [--list-epics]
//
// --description applies to the --milestone or --epic just before it. Every
// action is idempotent in the adapter, so rerunning setup creates nothing
// twice. The tracker comes from workspace.json → workspace.tracker. Output is
// one JSON object: { labels, milestones, epics, epicNames? }. Exit 1 on a
// usage error or a failed adapter call, with the message on stderr.
//
// --root only locates workspace.json. A tracker with `repo: "auto"` resolves
// its repo from the git remote of the current directory, so run it from the
// launcher, as the skill does.

import { readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTracker } from './trackers/interface.mjs';
import { wantsHelp, printUsage } from '../lib/usage.mjs';

export function parseArgs(argv) {
  const args = { root: process.cwd(), labels: false, milestones: [], epics: [], listEpics: false };
  let last = null; // the milestone or epic a --description belongs to
  const value = (i, flag) => {
    const v = argv[i];
    if (v === undefined || v.startsWith('--')) throw new Error(`${flag} needs a value`);
    return v;
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    // Any flag but --description ends the item before it, so a description
    // given after another flag is refused rather than attached to it.
    if (a !== '--description' && a !== '--milestone' && a !== '--epic') last = null;
    if (a === '--root') args.root = value(++i, a);
    else if (a === '--labels') args.labels = true;
    else if (a === '--list-epics') args.listEpics = true;
    else if (a === '--milestone') {
      last = { title: value(++i, a) };
      args.milestones.push(last);
    } else if (a === '--epic') {
      last = { name: value(++i, a) };
      args.epics.push(last);
    } else if (a === '--description') {
      if (last === null) throw new Error('--description must come right after its --milestone or --epic');
      if (last.description !== undefined) throw new Error('--description given twice for one --milestone or --epic');
      last.description = value(++i, a);
    } else throw new Error(`unknown argument: ${a}`);
  }
  if (!args.labels && !args.listEpics && args.milestones.length === 0 && args.epics.length === 0) {
    throw new Error('nothing to do — pass --labels, --milestone, --epic or --list-epics');
  }
  return args;
}

/**
 * Run the requested actions against a tracker, in a fixed order: labels,
 * milestones, epics, then the epic list. Returns the summary the CLI prints.
 */
export async function runSetup(tracker, args) {
  const summary = { labels: false, milestones: [], epics: [] };
  if (args.labels) {
    await tracker.ensureLabels();
    summary.labels = true;
  }
  for (const m of args.milestones) {
    await tracker.ensureMilestone(m.description === undefined ? { title: m.title } : m);
    summary.milestones.push(m.title);
  }
  for (const e of args.epics) {
    const epic = await tracker.createEpic(e.description === undefined ? { name: e.name } : e);
    summary.epics.push(epic?.name ?? e.name);
  }
  if (args.listEpics) summary.epicNames = (await tracker.listEpics()).map((e) => e.name);
  return summary;
}

function trackerConfig(root) {
  const path = join(resolve(root), 'workspace.json');
  let ws;
  try {
    ws = JSON.parse(readFileSync(path, 'utf-8'));
  } catch (err) {
    throw new Error(`cannot read ${path} (${err.message}) — is --root the launcher?`);
  }
  const config = ws?.workspace?.tracker;
  if (!config) throw new Error(`${path} configures no tracker (workspace.tracker)`);
  return config;
}

function isMainModule(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(metaUrl)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isMainModule(import.meta.url)) {
  try {
    if (wantsHelp(process.argv)) {
      printUsage(import.meta.url);
    } else {
      const args = parseArgs(process.argv);
      // A writeIdentity token command runs from the workspace root (gh:254).
      const summary = await runSetup(createTracker(trackerConfig(args.root), { cwd: resolve(args.root) }), args);
      process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    }
  } catch (err) {
    process.stderr.write(`tracker-setup: ${err.message}\n`);
    process.exit(1);
  }
}

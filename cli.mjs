#!/usr/bin/env node
// gh-size-guard — check a directory against file/total size limits.
// Usage: gh-size-guard [dir] [--preset makefun|github] [--max-file 256KiB]
//        [--max-total 1MiB] [--exclude <glob,...>] [--json] [--check] [--no-gitignore]
import { resolve } from 'node:path';
import { PRESETS, check, formatReport, formatJson, parseSize } from './index.mjs';

function usage() {
  return `gh-size-guard — flag files that break size limits

Usage: gh-size-guard [dir] [options]

Options:
  --preset <name>      makefun | github (see README for values)
  --max-file <size>    per-file limit, e.g. 256KiB, 1MB, 102400
  --max-total <size>   total limit for all scanned files, e.g. 1MiB
  --warn-file <size>   warn (don't fail) above this per-file size
  --exclude <globs>    comma-separated .gitignore-style globs to skip
  --no-gitignore       ignore .gitignore (scan everything except .git/node_modules)
  --json               machine-readable JSON output
  --check              CI mode: same check, plain output, exit code only
  --help, -h           show this help

Exit codes: 0 clean (warnings allowed), 1 violations found, 2 usage error.
.git and node_modules are always skipped; symlinks count as 0 bytes.`;
}

function parseArgs(argv) {
  const opts = { dir: '.', preset: null, maxFile: undefined, maxTotal: undefined,
    warnFile: undefined, exclude: [], noGitignore: false, json: false, check: false };
  const args = [...argv];
  while (args.length) {
    const a = args.shift();
    if (a === '--help' || a === '-h') return { help: true };
    if (a === '--json') opts.json = true;
    else if (a === '--check') opts.check = true;
    else if (a === '--no-gitignore') opts.noGitignore = true;
    else if (a === '--preset') opts.preset = args.shift();
    else if (a === '--max-file') opts.maxFile = parseSize(args.shift());
    else if (a === '--max-total') opts.maxTotal = parseSize(args.shift());
    else if (a === '--warn-file') opts.warnFile = parseSize(args.shift());
    else if (a === '--exclude') opts.exclude.push(...args.shift().split(',').map((s) => s.trim()).filter(Boolean));
    else if (a.startsWith('--')) throw new Error(`unknown option: ${a}`);
    else if (a.startsWith('-') && a.length > 1) throw new Error(`unknown option: ${a}`);
    else opts.dir = a;
  }
  if (!opts.preset && opts.maxFile === undefined && opts.maxTotal === undefined && opts.warnFile === undefined) {
    opts.preset = 'makefun'; // default: the strictest common cap
  }
  return opts;
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`error: ${err.message}\n\n${usage()}`);
    process.exit(2);
  }
  if (opts.help) {
    console.log(usage());
    return;
  }
  const root = resolve(opts.dir);
  let report;
  try {
    report = await check(root, opts);
  } catch (err) {
    console.error(`error: ${err.message}`);
    process.exit(2);
  }
  if (opts.json) {
    console.log(formatJson(report));
  } else {
    if (opts.preset) {
      console.log(`preset: ${opts.preset} — ${PRESETS[opts.preset].description}\n`);
    }
    console.log(formatReport(report, { useColor: !opts.check && process.stdout.isTTY }));
  }
  process.exit(report.ok ? 0 : 1);
}

main();

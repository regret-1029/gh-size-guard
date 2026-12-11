// gh-size-guard — scan a directory and flag files that break size limits.
// Zero dependencies, Node 18+. Library entry point; see cli.mjs for the CLI.
import { readdir, stat, readFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

export const KiB = 1024;
export const MiB = 1024 * KiB;
export const GiB = 1024 * MiB;

/** Built-in presets. Values are bytes; null means "no limit". */
export const PRESETS = {
  // make.fun code bounties cap the whole entry repo at 1 MiB (verified from the
  // cube-solver bounty kit RULES.txt: "at most 1 MiB (1,048,576 bytes), all its
  // files together, every one counted"). The 256 KiB per-file value is NOT a
  // platform rule — it is a conservative guardrail so one big file cannot eat
  // a quarter of the budget unnoticed.
  makefun: {
    maxFile: 256 * KiB,
    maxTotal: 1 * MiB,
    warnFile: null,
    description: 'make.fun code bounty: repo total ≤ 1 MiB, single file ≤ 256 KiB (guardrail)',
  },
  // GitHub blocks pushes containing a file over 100 MiB and warns above 50 MiB.
  // There is no hard total cap, so maxTotal stays null (soft cap: none).
  github: {
    maxFile: 100 * MiB,
    maxTotal: null,
    warnFile: 50 * MiB,
    description: 'GitHub: single file ≤ 100 MiB (blocked above), warn above 50 MiB',
  },
};

/** Directories always skipped, whatever the options say. */
export const ALWAYS_SKIP_DIRS = new Set(['.git', 'node_modules']);

/**
 * Parse a human size like "256KiB", "1 MB", "1.5MiB", "1024" into bytes.
 * Bare numbers are bytes. KB/MB/GB are decimal (1000-based), KiB/MiB/GiB
 * are binary (1024-based). Throws on anything it cannot parse.
 */
export function parseSize(input) {
  if (typeof input === 'number') {
    if (!Number.isFinite(input) || input < 0) throw new Error(`invalid size: ${input}`);
    return Math.floor(input);
  }
  if (typeof input !== 'string') throw new Error(`invalid size: ${String(input)}`);
  const m = input.trim().match(/^(\d+(?:\.\d+)?)\s*([kmgt]?i?b?)?$/i);
  if (!m) throw new Error(`invalid size: ${JSON.stringify(input)}`);
  const value = Number(m[1]);
  const unit = (m[2] || 'b').toLowerCase();
  const mult = {
    '': 1, b: 1,
    kb: 1000, mb: 1000 ** 2, gb: 1000 ** 3, tb: 1000 ** 4,
    kib: KiB, mib: MiB, gib: GiB, tib: GiB * KiB,
  }[unit];
  if (mult === undefined) throw new Error(`invalid size unit: ${JSON.stringify(input)}`);
  const bytes = value * mult;
  if (!Number.isFinite(bytes) || bytes < 0) throw new Error(`invalid size: ${JSON.stringify(input)}`);
  return Math.floor(bytes);
}

/** Format bytes as a short human string, e.g. 1536 -> "1.50 KiB". */
export function formatBytes(bytes) {
  if (bytes < KiB) return `${bytes} B`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let value = bytes;
  let i = -1;
  while (value >= KiB && i < units.length - 1) { value /= KiB; i++; }
  return `${value >= 100 ? Math.round(value) : value.toFixed(2).replace(/\.?0+$/, '')} ${units[i]}`;
}

/**
 * Convert one .gitignore-style glob to a RegExp.
 * Supports `*`, `**`, `?`, a trailing `/` (directory only), a leading `/`
 * (anchored to the scan root), and `!` negation is handled by the caller.
 * Patterns without a `/` match the basename at any depth, like git does.
 */
export function globToRegExp(pattern) {
  let p = pattern.trim();
  let dirOnly = false;
  if (p.endsWith('/')) { dirOnly = true; p = p.slice(0, -1); }
  let anchored = false;
  if (p.startsWith('/')) { anchored = true; p = p.slice(1); }
  if (!p) return null;
  if (!p.includes('/')) anchored = false; // basename match at any depth
  let re = '';
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === '*') {
      if (p[i + 1] === '*') {
        // "**/" matches zero or more directories; "**" matches anything
        if (p[i + 2] === '/') { re += '(?:[^/]+/)*'; i += 2; }
        else { re += '.*'; i++; }
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if ('.+^${}()|[]\\'.includes(c)) re += `\\${c}`;
    else re += c;
  }
  const body = anchored ? `^${re}` : `(^|/)${re}`;
  // Directory-only patterns also match everything underneath the directory.
  return new RegExp(dirOnly ? `${body}(/|$)` : `${body}$`);
}

/** True when relPath (posix-style, relative to scan root) matches any glob. */
export function matchesAny(relPath, patterns) {
  const posix = relPath.split(sep).join('/');
  let ignored = false;
  for (const raw of patterns) {
    const negated = raw.startsWith('!');
    const pattern = negated ? raw.slice(1) : raw;
    const re = globToRegExp(pattern);
    if (re && re.test(posix)) ignored = !negated;
  }
  return ignored;
}

/** Read .gitignore files from the scan root (only the root one — cheap and covers 99%). */
export async function loadGitignore(root) {
  try {
    const text = await readFile(join(root, '.gitignore'), 'utf8');
    return text.split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'));
  } catch {
    return [];
  }
}

/**
 * Recursively scan `root`, returning { files, totalBytes, scanned }.
 * files: [{ path (relative, posix), size, absolute }], sorted by size desc.
 * Skips .git and node_modules always, .gitignore patterns (unless options.noGitignore),
 * and options.exclude globs. Symlinks are skipped and counted as 0 bytes,
 * matching how make.fun weighs a repo tree.
 */
export async function scanDir(root, options = {}) {
  const ignorePatterns = options.noGitignore ? [] : await loadGitignore(root);
  const exclude = options.exclude || [];
  const files = [];
  let scanned = 0;

  async function walk(dir) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return; // unreadable directory: skip, don't crash the scan
    }
    for (const entry of entries) {
      const abs = join(dir, entry.name);
      const rel = relative(root, abs);
      const posix = rel.split(sep).join('/');
      if (entry.isDirectory()) {
        if (ALWAYS_SKIP_DIRS.has(entry.name)) continue;
        if (matchesAny(posix, ignorePatterns) || matchesAny(posix, exclude)) continue;
        await walk(abs);
      } else if (entry.isFile()) {
        if (matchesAny(posix, ignorePatterns) || matchesAny(posix, exclude)) continue;
        let size;
        try {
          size = (await stat(abs)).size;
        } catch {
          continue;
        }
        scanned++;
        files.push({ path: posix, size, absolute: abs });
      }
      // symlinks, sockets, fifos: skipped, counted as 0 bytes
    }
  }

  await walk(root);
  files.sort((a, b) => b.size - a.size);
  const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
  return { files, totalBytes, scanned };
}

/**
 * Check a directory against limits. Returns a report:
 * { root, files, totalBytes, scanned, limits, violations, warnings, ok }
 * violations: [{ path, size, limit, kind: 'file' | 'total' }]
 * warnings:   [{ path, size, limit, kind: 'file-warn' }]
 */
export async function check(root, options = {}) {
  const preset = options.preset ? PRESETS[options.preset] : null;
  if (options.preset && !preset) {
    throw new Error(`unknown preset: ${JSON.stringify(options.preset)} (available: ${Object.keys(PRESETS).join(', ')})`);
  }
  const limits = {
    maxFile: options.maxFile ?? preset?.maxFile ?? null,
    maxTotal: options.maxTotal ?? preset?.maxTotal ?? null,
    warnFile: options.warnFile ?? preset?.warnFile ?? null,
  };
  const { files, totalBytes, scanned } = await scanDir(root, options);
  const violations = [];
  const warnings = [];
  for (const f of files) {
    if (limits.maxFile !== null && f.size > limits.maxFile) {
      violations.push({ path: f.path, size: f.size, limit: limits.maxFile, kind: 'file' });
    } else if (limits.warnFile !== null && f.size > limits.warnFile) {
      warnings.push({ path: f.path, size: f.size, limit: limits.warnFile, kind: 'file-warn' });
    }
  }
  if (limits.maxTotal !== null && totalBytes > limits.maxTotal) {
    violations.push({ path: '(total)', size: totalBytes, limit: limits.maxTotal, kind: 'total' });
  }
  return { root, files, totalBytes, scanned, limits, violations, warnings, ok: violations.length === 0 };
}

/** Human-readable table report. `useColor` defaults to TTY detection. */
export function formatReport(report, { useColor = process.stdout.isTTY } = {}) {
  const red = (s) => (useColor ? `\x1b[31m${s}\x1b[0m` : s);
  const yellow = (s) => (useColor ? `\x1b[33m${s}\x1b[0m` : s);
  const green = (s) => (useColor ? `\x1b[32m${s}\x1b[0m` : s);
  const lines = [];
  const statusOf = (f) => {
    if (report.violations.some((v) => v.kind === 'file' && v.path === f.path)) return red('OVER ');
    if (report.warnings.some((w) => w.path === f.path)) return yellow('WARN ');
    return green('ok   ');
  };
  const pad = (s, n) => s.padEnd(n);
  const pathWidth = Math.max(4, ...report.files.map((f) => f.path.length));
  lines.push(`${pad('FILE', pathWidth)}  SIZE       STATUS`);
  lines.push(`${'-'.repeat(pathWidth)}  ${'-'.repeat(10)}  ${'-'.repeat(6)}`);
  for (const f of report.files) {
    lines.push(`${pad(f.path, pathWidth)}  ${pad(formatBytes(f.size), 10)}  ${statusOf(f)}`);
  }
  lines.push('');
  lines.push(`Files scanned: ${report.scanned}   Total: ${formatBytes(report.totalBytes)}` +
    (report.limits.maxTotal !== null ? ` / limit ${formatBytes(report.limits.maxTotal)}` : '') +
    (report.limits.maxFile !== null ? `   Max file: ${formatBytes(report.limits.maxFile)}` : ''));
  if (report.warnings.length) {
    for (const w of report.warnings) {
      lines.push(yellow(`WARN  ${w.path} is ${formatBytes(w.size)} (warn above ${formatBytes(w.limit)})`));
    }
  }
  if (report.violations.length) {
    for (const v of report.violations) {
      lines.push(v.kind === 'total'
        ? red(`FAIL  total size ${formatBytes(v.size)} exceeds limit ${formatBytes(v.limit)}`)
        : red(`FAIL  ${v.path} is ${formatBytes(v.size)} (limit ${formatBytes(v.limit)})`));
    }
    lines.push(red(`${report.violations.length} violation(s) — exit 1`));
  } else {
    lines.push(green(report.warnings.length ? 'No violations (warnings only) — exit 0' : 'All clear — exit 0'));
  }
  return lines.join('\n');
}

/** JSON report (stable shape for CI parsing). */
export function formatJson(report) {
  return JSON.stringify({
    root: report.root,
    scanned: report.scanned,
    totalBytes: report.totalBytes,
    limits: report.limits,
    violations: report.violations,
    warnings: report.warnings,
    ok: report.ok,
    files: report.files.map((f) => ({ path: f.path, size: f.size })),
  }, null, 2);
}

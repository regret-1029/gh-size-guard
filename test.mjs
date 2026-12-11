// Tests for gh-size-guard. Run: npm test  (node --test test.mjs)
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  parseSize, formatBytes, PRESETS, check, scanDir, formatJson, matchesAny,
} from './index.mjs';

const run = promisify(execFile);
const CLI = new URL('./cli.mjs', import.meta.url).pathname;

async function fixture(files) {
  const dir = await mkdtemp(join(tmpdir(), 'gh-size-guard-'));
  for (const [rel, content] of Object.entries(files)) {
    const p = join(dir, rel);
    await mkdir(join(p, '..'), { recursive: true });
    await writeFile(p, content);
  }
  return dir;
}

test('parseSize: bare bytes, KB/MB decimal, KiB/MiB binary, spaces, decimals', () => {
  assert.equal(parseSize('1024'), 1024);
  assert.equal(parseSize(512), 512);
  assert.equal(parseSize('1KB'), 1000);
  assert.equal(parseSize('1MB'), 1_000_000);
  assert.equal(parseSize('1KiB'), 1024);
  assert.equal(parseSize('1MiB'), 1_048_576);
  assert.equal(parseSize('256KiB'), 262_144);
  assert.equal(parseSize('1.5 MiB'), 1_572_864);
  assert.equal(parseSize('2 gb'), 2_000_000_000);
  assert.equal(parseSize('1GiB'), 1_073_741_824);
});

test('parseSize: rejects garbage, negatives, unknown units', () => {
  assert.throws(() => parseSize('abc'), /invalid size/);
  assert.throws(() => parseSize('-5KB'), /invalid size/);
  assert.throws(() => parseSize('10XB'), /invalid size/);
  assert.throws(() => parseSize(''), /invalid size/);
  assert.throws(() => parseSize(null), /invalid size/);
});

test('formatBytes: bytes, KiB, MiB rounding', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(1024), '1 KiB');
  assert.equal(formatBytes(1536), '1.5 KiB');
  assert.equal(formatBytes(1_048_576), '1 MiB');
  assert.equal(formatBytes(1_572_864), '1.5 MiB');
});

test('presets: makefun total is exactly the verified 1 MiB cap', () => {
  assert.equal(PRESETS.makefun.maxTotal, 1_048_576);
  assert.equal(PRESETS.makefun.maxFile, 256 * 1024);
  assert.equal(PRESETS.github.maxFile, 100 * 1024 * 1024);
  assert.equal(PRESETS.github.warnFile, 50 * 1024 * 1024);
  assert.equal(PRESETS.github.maxTotal, null);
});

test('scan: nested dirs are walked, files sorted biggest first', async () => {
  const dir = await fixture({
    'a.txt': 'x'.repeat(10),
    'sub/b.txt': 'x'.repeat(100),
    'sub/deep/c.txt': 'x'.repeat(50),
  });
  try {
    const { files, totalBytes, scanned } = await scanDir(dir);
    assert.equal(scanned, 3);
    assert.equal(totalBytes, 160);
    assert.deepEqual(files.map((f) => f.path), ['sub/b.txt', 'sub/deep/c.txt', 'a.txt']);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('scan: empty dir reports zero files and zero bytes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gh-size-guard-'));
  try {
    const { files, totalBytes, scanned } = await scanDir(dir);
    assert.deepEqual(files, []);
    assert.equal(totalBytes, 0);
    assert.equal(scanned, 0);
    const report = await check(dir, { preset: 'makefun' });
    assert.equal(report.ok, true);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('skip rules: .git and node_modules always skipped, .gitignore honoured', async () => {
  const dir = await fixture({
    '.git/config': 'x'.repeat(100),
    'node_modules/pkg/index.js': 'x'.repeat(100),
    'dist/bundle.js': 'x'.repeat(100),
    'keep.txt': 'x'.repeat(10),
    '.gitignore': 'dist/\n',
  });
  try {
    const { files } = await scanDir(dir);
    // .gitignore itself is a real file and is scanned; dist/ is honoured
    assert.deepEqual(files.map((f) => f.path), ['keep.txt', '.gitignore']);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('skip rules: --exclude globs and negation in matchesAny', async () => {
  assert.equal(matchesAny('a.log', ['*.log']), true);
  assert.equal(matchesAny('sub/a.log', ['*.log']), true);
  assert.equal(matchesAny('a.log', ['*.log', '!a.log']), false);
  assert.equal(matchesAny('assets/big.bin', ['assets/**']), true);
  assert.equal(matchesAny('src/x.ts', ['*.log']), false);
  const dir = await fixture({ 'a.log': 'x', 'b.txt': 'x' });
  try {
    const { files } = await scanDir(dir, { exclude: ['*.log'] });
    assert.deepEqual(files.map((f) => f.path), ['b.txt']);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('skip rules: symlinks are skipped and count as 0 bytes', async () => {
  const dir = await fixture({ 'real.txt': 'x'.repeat(100) });
  try {
    await symlink(join(dir, 'real.txt'), join(dir, 'link.txt'));
    const { files, totalBytes } = await scanDir(dir);
    assert.deepEqual(files.map((f) => f.path), ['real.txt']);
    assert.equal(totalBytes, 100);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('check: per-file and total violations, warnings do not fail', async () => {
  const dir = await fixture({
    'small.txt': 'x'.repeat(100),
    'big.txt': 'x'.repeat(600),
    'warn.txt': 'x'.repeat(300),
  });
  try {
    const report = await check(dir, { maxFile: 500, maxTotal: 900, warnFile: 200 });
    assert.equal(report.ok, false);
    assert.equal(report.violations.length, 2); // big.txt + total (1000 > 900)
    assert.equal(report.violations[0].path, 'big.txt');
    assert.equal(report.violations[0].kind, 'file');
    assert.equal(report.violations[1].kind, 'total');
    assert.equal(report.warnings.length, 1);
    assert.equal(report.warnings[0].path, 'warn.txt');
    const clean = await check(dir, { maxFile: 1024, maxTotal: 2048, warnFile: 200 });
    assert.equal(clean.ok, true);
    // big.txt (600) and warn.txt (300) both exceed the 200 warn threshold
    assert.equal(clean.warnings.length, 2);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('check: unknown preset throws', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gh-size-guard-'));
  try {
    await assert.rejects(() => check(dir, { preset: 'nope' }), /unknown preset/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('JSON output: stable shape with limits, violations, files', async () => {
  const dir = await fixture({ 'big.txt': 'x'.repeat(600) });
  try {
    const report = await check(dir, { maxFile: 500 });
    const parsed = JSON.parse(formatJson(report));
    assert.equal(parsed.ok, false);
    assert.equal(parsed.scanned, 1);
    assert.equal(parsed.totalBytes, 600);
    assert.equal(parsed.limits.maxFile, 500);
    assert.equal(parsed.violations.length, 1);
    assert.equal(parsed.violations[0].path, 'big.txt');
    assert.deepEqual(parsed.files, [{ path: 'big.txt', size: 600 }]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('CLI: exit 0 when clean, 1 on violation, 2 on bad usage', async () => {
  const cleanDir = await fixture({ 'a.txt': 'hello' });
  const badDir = await fixture({ 'big.txt': 'x'.repeat(2000) });
  try {
    const clean = await run(process.execPath, [CLI, cleanDir, '--max-file', '1KiB']);
    assert.equal(clean.stdout.includes('All clear'), true);

    await assert.rejects(
      run(process.execPath, [CLI, badDir, '--max-file', '1KiB']),
      (err) => { assert.equal(err.code, 1); assert.match(err.stdout, /FAIL/); return true; },
    );

    await assert.rejects(
      run(process.execPath, [CLI, cleanDir, '--bogus']),
      (err) => { assert.equal(err.code, 2); assert.match(err.stderr, /unknown option/); return true; },
    );

    // --json still prints valid JSON on exit 1 (execFile rejects on non-zero exit)
    const jsonErr = await run(process.execPath, [CLI, badDir, '--max-file', '1KiB', '--json'])
      .then(() => null, (err) => err);
    assert.ok(jsonErr);
    assert.equal(jsonErr.code, 1);
    assert.equal(JSON.parse(jsonErr.stdout).ok, false);
  } finally {
    await rm(cleanDir, { recursive: true, force: true });
    await rm(badDir, { recursive: true, force: true });
  }
});

test('CLI: default preset is makefun (1 MiB total cap)', async () => {
  const dir = await fixture({ 'big.txt': 'x'.repeat(1_100_000) });
  try {
    await assert.rejects(
      run(process.execPath, [CLI, dir]),
      (err) => { assert.equal(err.code, 1); assert.match(err.stdout, /preset: makefun/); return true; },
    );
  } finally { await rm(dir, { recursive: true, force: true }); }
});

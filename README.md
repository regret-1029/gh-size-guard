# gh-size-guard

Zero-dependency Node CLI that scans a repository and flags files that break size
limits — before the platform does. Born from make.fun's 1 MiB repo cap: a
submission refused for size is a submission wasted.

## Install

Requires Node 18+.

```sh
npm install -g gh-size-guard
# or run it in place:
node cli.mjs [dir] [options]
```

## Usage

```sh
gh-size-guard                    # scan . with the makefun preset (default)
gh-size-guard ./my-repo          # scan a specific directory
gh-size-guard --preset github    # GitHub's 100 MiB file limit
gh-size-guard --max-file 500KiB --max-total 2MiB
gh-size-guard --json             # machine-readable output for CI
gh-size-guard --check            # CI/pre-commit mode: plain output, exit code only
```

`.git` and `node_modules` are always skipped, `.gitignore` is honoured
(use `--no-gitignore` to disable), and symlinks count as 0 bytes — the same
way make.fun weighs a repo tree.

## Presets

| Preset | Per-file limit | Total limit | Warn above | Notes |
|---|---|---|---|---|
| `makefun` (default) | 256 KiB | **1 MiB** | — | Total cap is make.fun's real rule (verified from the cube-solver bounty kit RULES.txt: "at most 1 MiB (1,048,576 bytes), all its files together, every one counted"). The 256 KiB per-file value is a conservative guardrail, not a platform rule. |
| `github` | 100 MiB | — | 50 MiB | GitHub blocks pushes with a file over 100 MiB and warns above 50 MiB. No total cap. |

Custom limits override the preset: `--max-file`, `--max-total`, `--warn-file`
accept `B`, `KB`/`MB`/`GB` (decimal, 1000-based), `KiB`/`MiB`/`GiB`
(binary, 1024-based), or bare bytes — e.g. `256KiB`, `1.5 MB`, `102400`.

## Options

| Flag | Description |
|---|---|
| `--preset <name>` | `makefun` or `github` |
| `--max-file <size>` | Per-file limit |
| `--max-total <size>` | Total limit for all scanned files |
| `--warn-file <size>` | Warn (don't fail) above this per-file size |
| `--exclude <globs>` | Comma-separated `.gitignore`-style globs to skip, e.g. `--exclude "*.log,dist/**"` |
| `--no-gitignore` | Ignore `.gitignore` |
| `--json` | Machine-readable JSON output |
| `--check` | CI mode: plain output, exit code only |
| `--help`, `-h` | Show help |

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Clean (warnings allowed) |
| 1 | One or more violations found |
| 2 | Usage error (unknown flag, bad size, unknown preset) |

## Examples

```sh
# Fail CI if the repo would bust make.fun's 1 MiB cap
gh-size-guard --check

# Pre-commit hook (package.json)
{ "scripts": { "precommit": "gh-size-guard --check" } }

# GitHub Actions
- run: npx gh-size-guard --preset github --json

# Check only source, ignore generated assets
gh-size-guard --exclude "dist/**,*.min.js" --max-total 512KiB
```

Example output:

```
preset: makefun — make.fun code bounty: repo total ≤ 1 MiB, single file ≤ 256 KiB (guardrail)

FILE         SIZE       STATUS
-----------  ----------  ------
main.ts      51.34 KiB  ok
README.md    3.03 KiB   ok

Files scanned: 2   Total: 54.37 KiB / limit 1 MiB   Max file: 256 KiB
All clear — exit 0
```

## Library use

```js
import { check, formatJson } from 'gh-size-guard';

const report = await check('./my-repo', { preset: 'makefun' });
console.log(report.ok ? 'clean' : report.violations);
```

Exports: `parseSize`, `formatBytes`, `PRESETS`, `scanDir`, `check`,
`formatReport`, `formatJson`, `matchesAny`, `loadGitignore`.

## Tests

```sh
npm test   # node --test, 14 tests, no dependencies
```

## License

MIT

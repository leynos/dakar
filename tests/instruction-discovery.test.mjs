/**
 * Integration tests for trusted instruction discovery against real Git
 * repositories.
 *
 * These cases exercise the Git adapter end to end: ancestry listing, blob
 * reading, range detection, the trusted-commit rule, symbolic links, size
 * bounds, odd directory names, SHA-256 repositories, and fail-closed Git
 * errors. The pure applicability arithmetic is covered separately.
 *
 * @module
 */
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { onTestFinished, describe, test } from 'bun:test'
import { createGitReader, discoverInstructionScope, loadRootInstructions } from '../scripts/instruction-discovery.mjs'
/** Run one Git command in a fixture repository. */
function git(repo, args) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}
/** Create an empty fixture repository and register its cleanup. */
function makeRepo({ objectFormat } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dakar-instruction-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  if (objectFormat) git(dir, ['init', `--object-format=${objectFormat}`, '-b', 'main'])
  else git(dir, ['init', '-b', 'main'])
  git(dir, ['config', 'user.name', 'Dakar test'])
  git(dir, ['config', 'user.email', 'dakar@example.invalid'])
  return dir
}
/** Write a repository file, creating parent directories. */
function write(repo, path, content) {
  const target = join(repo, path)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, content)
}
/** Stage everything and commit, returning the commit id. */
function commitAll(repo, message = 'fixture commit') {
  git(repo, ['add', '-A'])
  git(repo, ['commit', '--allow-empty', '-m', message])
  return git(repo, ['rev-parse', 'HEAD'])
}
/** Create a repository whose trusted base holds the entry `writeEntry` produces. */
function repoWithEntry(writeEntry, options) {
  const repo = makeRepo(options)
  writeEntry(repo)
  return { repo, base: commitAll(repo, 'trusted base') }
}
/** Discover scope for one changed path against a single-entry fixture. */
function discoverEntry(writeEntry, changedPaths = ['src/a.ts']) {
  const { repo, base } = repoWithEntry(writeEntry)
  return discoverInstructionScope(createGitReader(repo), { baseRef: base, headRef: 'HEAD', changedPaths })
}
/** Load root instructions from a single-entry fixture. */
function loadRootEntry(writeEntry, options) {
  const { repo, base } = repoWithEntry(writeEntry, options)
  return { base, loaded: loadRootInstructions(createGitReader(repo), base) }
}
/** Assert that discovery loaded no files and reported exactly these codes. */
function expectSkipped(report, codes) {
  assert.deepEqual(report.files, [])
  assert.deepEqual(
    report.diagnostics.map((diagnostic) => diagnostic.code),
    codes,
  )
}
/** Assert the report's file paths, in report order. */
function expectFiles(report, paths) {
  assert.deepEqual(
    report.files.map((file) => file.path),
    paths,
  )
}
/** Repository-relative paths of a report chain. */
function chainFiles(report, chain) {
  return chain.fileIndices.map((index) => report.files[index].path)
}
/** The single chain whose paths include `path`. */
function chainFor(report, path) {
  const chain = report.chains.find((candidate) => candidate.paths.includes(path))
  assert.ok(chain, `no chain for ${path}`)
  return chain
}
describe('discoverInstructionScope', () => {
  test('the design example resolves nested chains and the case variant', () => {
    const repo = makeRepo()
    write(repo, 'AGENTS.md', '# Root\n')
    write(repo, 'packages/api/AGENTS.md', '# API\n')
    write(repo, 'packages/api/src/AGENTS.md', '# API source\n')
    write(repo, 'packages/web/agents.md', '# Not an instruction file\n')
    const base = commitAll(repo, 'trusted base')
    write(repo, 'packages/api/src/routes.ts', 'export const routes = []\n')
    write(repo, 'packages/api-client/index.ts', 'export const client = {}\n')
    write(repo, 'packages/web/app.tsx', 'export const app = null\n')
    commitAll(repo, 'reviewed change')
    const report = discoverInstructionScope(createGitReader(repo), {
      baseRef: base,
      headRef: 'HEAD',
      changedPaths: ['packages/api/src/routes.ts', 'packages/api-client/index.ts', 'packages/web/app.tsx'],
    })
    assert.equal(report.trustedCommit, base)
    expectFiles(report, ['AGENTS.md', 'packages/api/AGENTS.md', 'packages/api/src/AGENTS.md'])
    assert.deepEqual(chainFiles(report, chainFor(report, 'packages/api/src/routes.ts')), [
      'AGENTS.md',
      'packages/api/AGENTS.md',
      'packages/api/src/AGENTS.md',
    ])
    assert.deepEqual(chainFiles(report, chainFor(report, 'packages/api-client/index.ts')), ['AGENTS.md'])
    assert.deepEqual(chainFiles(report, chainFor(report, 'packages/web/app.tsx')), ['AGENTS.md'])
    assert.deepEqual(
      report.diagnostics
        .filter((diagnostic) => diagnostic.code === 'name-case-variant')
        .map((diagnostic) => diagnostic.path),
      ['packages/web/agents.md'],
    )
  })
  test('instruction text comes from the trusted base, not the head or working tree', () => {
    const repo = makeRepo()
    write(repo, 'AGENTS.md', '# Trusted root\n')
    write(repo, 'packages/api/AGENTS.md', '# Trusted API\n')
    const base = commitAll(repo, 'trusted base')
    write(repo, 'packages/api/AGENTS.md', '# Head rewrite\n')
    commitAll(repo, 'reviewed change')
    // Leave uncommitted working-tree edits after the head commit: discovery
    // must ignore both the head and the working tree.
    write(repo, 'packages/api/AGENTS.md', '# Working tree rewrite\n')
    write(repo, 'AGENTS.md', '# Untracked working tree rewrite\n')
    const report = discoverInstructionScope(createGitReader(repo), {
      baseRef: base,
      headRef: 'HEAD',
      changedPaths: ['packages/api/agents-note.ts'],
    })
    assert.equal(report.files.find((file) => file.path === 'packages/api/AGENTS.md').content, '# Trusted API\n')
    assert.equal(report.files.find((file) => file.path === 'AGENTS.md').content, '# Trusted root\n')
    assert.deepEqual(
      report.diagnostics
        .filter((diagnostic) => diagnostic.code === 'range-instruction-changed')
        .map((diagnostic) => diagnostic.path),
      ['packages/api/AGENTS.md'],
    )
  })
  test('a rename between instruction scopes is reported on the destination', () => {
    const repo = makeRepo()
    write(repo, 'AGENTS.md', '# Root\n')
    write(repo, 'packages/crypto/AGENTS.md', '# Crypto\n')
    write(repo, 'packages/crypto/sign.ts', 'export const sign = () => 1\n')
    const base = commitAll(repo, 'trusted base')
    mkdirSync(join(repo, 'crypto-v2'), { recursive: true })
    git(repo, ['mv', 'packages/crypto/sign.ts', 'crypto-v2/sign.ts'])
    commitAll(repo, 'move signing out of the crypto scope')
    const report = discoverInstructionScope(createGitReader(repo), {
      baseRef: base,
      headRef: 'HEAD',
      changedPaths: ['crypto-v2/sign.ts'],
    })
    const changed = report.diagnostics.filter((diagnostic) => diagnostic.code === 'path-scope-changed')
    assert.equal(changed.length, 1)
    assert.equal(changed[0].path, 'crypto-v2/sign.ts')
    assert.deepEqual(chainFiles(report, chainFor(report, 'crypto-v2/sign.ts')), ['AGENTS.md'])
  })
  test('an executable AGENTS.md is accepted', () => {
    const report = discoverEntry((repo) => {
      write(repo, 'AGENTS.md', '# Root\n')
      chmodSync(join(repo, 'AGENTS.md'), 0o755)
    })
    expectFiles(report, ['AGENTS.md'])
    assert.deepEqual(report.diagnostics, [])
  })
  test('a directory named AGENTS.md is reported and skipped', () => {
    expectSkipped(
      discoverEntry((repo) => write(repo, 'AGENTS.md/notes.txt', 'not an instruction file\n')),
      ['entry-not-blob'],
    )
  })
  test('a blob over 4 MiB is reported and not loaded', () => {
    expectSkipped(
      discoverEntry((repo) => write(repo, 'AGENTS.md', 'x'.repeat(4 * 1024 * 1024 + 1))),
      ['entry-too-large'],
    )
  })
  test('a blob between 1 MiB and 4 MiB is read and truncated', () => {
    const report = discoverEntry((repo) => write(repo, 'AGENTS.md', 'x'.repeat(2 * 1024 * 1024)))
    assert.equal(report.files.length, 1)
    assert.equal(report.files[0].truncated, true)
    assert.equal(report.files[0].content.length, 24_000)
    assert.deepEqual(
      report.diagnostics.map((diagnostic) => diagnostic.code),
      ['content-truncated'],
    )
  })
  test('invalid UTF-8 is decoded with replacement and reported', () => {
    const report = discoverEntry((repo) => write(repo, 'AGENTS.md', Buffer.from([0x23, 0x20, 0xff, 0x0a])))
    assert.equal(report.files[0].content, '# �\n')
    assert.deepEqual(
      report.diagnostics.map((diagnostic) => diagnostic.code),
      ['content-invalid-utf8'],
    )
  })
  test('directory names with brackets, spaces, and non-ASCII letters are listed literally', () => {
    const repo = makeRepo()
    write(repo, 'we[ir]d/AGENTS.md', '# Odd\n')
    write(repo, 'spaced dir/ünïcode/AGENTS.md', '# Spaced\n')
    const base = commitAll(repo, 'trusted base')
    const report = discoverInstructionScope(createGitReader(repo), {
      baseRef: base,
      headRef: 'HEAD',
      changedPaths: ['we[ir]d/file.ts', 'spaced dir/ünïcode/file.ts'],
    })
    expectFiles(report, ['we[ir]d/AGENTS.md', 'spaced dir/ünïcode/AGENTS.md'])
  })
  test('a SHA-256 repository is supported', () => {
    const { repo, base } = repoWithEntry((fixture) => write(fixture, 'AGENTS.md', '# Root\n'), {
      objectFormat: 'sha256',
    })
    const report = discoverInstructionScope(createGitReader(repo), {
      baseRef: base,
      headRef: 'HEAD',
      changedPaths: ['src/a.ts'],
    })
    assert.equal(report.trustedCommit, base)
    assert.match(base, /^[0-9a-f]{64}$/u)
    expectFiles(report, ['AGENTS.md'])
  })
  test('a catalogue larger than one read buffer loads in multiple batches', () => {
    const repo = makeRepo()
    const depthNames = Array.from({ length: 17 }, (_, index) => `d${index}`)
    for (let depth = 1; depth <= depthNames.length; depth += 1) {
      const directory = depthNames.slice(0, depth).join('/')
      const prefix = `${depth}:`
      write(repo, `${directory}/AGENTS.md`, `${prefix}${'x'.repeat(4 * 1024 * 1024 - prefix.length)}`)
    }
    const base = commitAll(repo, 'large trusted base')
    const batches = []
    const report = discoverInstructionScope(createGitReader(repo, { onBatch: (count) => batches.push(count) }), {
      baseRef: base,
      headRef: 'HEAD',
      changedPaths: [`${depthNames.join('/')}/routes.ts`],
    })
    let loaded = 0
    for (const count of batches) loaded += count
    assert.equal(report.files.length, 17)
    assert.equal(new Set(report.files.map((file) => file.objectId)).size, 17)
    assert.ok(batches.length > 1, `expected multiple batches, saw ${batches.length}`)
    assert.equal(loaded, 17)
    assert.equal(
      report.files.every((file) => file.truncated && file.content.length === 24_000),
      true,
    )
  })
  test('the batch budget accounts for per-object headers in both object formats', () => {
    for (const objectFormat of ['sha1', 'sha256']) {
      const repo = makeRepo({ objectFormat })
      const depthNames = Array.from({ length: 40 }, (_, index) => `s${index}`)
      for (let depth = 1; depth <= depthNames.length; depth += 1) {
        write(repo, `${depthNames.slice(0, depth).join('/')}/AGENTS.md`, `${depth}: small\n`)
      }
      write(repo, `${depthNames.join('/')}/large/AGENTS.md`, 'x'.repeat(4 * 1024 * 1024))
      const base = commitAll(repo, 'framing fixture')
      const batches = []
      const reader = createGitReader(repo, { batchReadBudget: 4 * 1024 * 1024 + 1024, onBatch: (count) => batches.push(count) })
      const report = discoverInstructionScope(reader, {
        baseRef: base,
        headRef: 'HEAD',
        changedPaths: [`${depthNames.join('/')}/large/routes.ts`],
      })
      assert.equal(report.files.length, 41)
      assert.ok(batches.length > 1, `expected multiple batches for ${objectFormat}`)
    }
  })
  test('diff.relative does not change instruction changes or rename endpoints', () => {
    const repo = makeRepo()
    write(repo, 'AGENTS.md', '# Root\n')
    write(repo, 'packages/api/AGENTS.md', '# API\n')
    write(repo, 'packages/web/AGENTS.md', '# Web\n')
    write(repo, 'packages/api/old.ts', 'export const old = 1\n')
    git(repo, ['config', 'diff.relative', 'true'])
    const base = commitAll(repo, 'trusted base')
    write(repo, 'packages/api/AGENTS.md', '# API changed\n')
    write(repo, 'packages/web/AGENTS.md', '# Web changed\n')
    git(repo, ['mv', 'packages/api/old.ts', 'packages/web/old.ts'])
    commitAll(repo, 'relative diff change')

    const report = discoverInstructionScope(createGitReader(join(repo, 'packages/api')), {
      baseRef: base,
      headRef: 'HEAD',
      changedPaths: ['packages/api/new.ts'],
    })
    assert.deepEqual(
      report.diagnostics
        .filter((diagnostic) => diagnostic.code === 'range-instruction-changed')
        .map((diagnostic) => diagnostic.path),
      ['packages/api/AGENTS.md', 'packages/web/AGENTS.md'],
    )
    const changed = report.diagnostics.filter((diagnostic) => diagnostic.code === 'path-scope-changed')
    assert.equal(changed.length, 1)
    assert.equal(changed[0].path, 'packages/web/old.ts')
  })

  test('repeated and empty instruction blobs share one bounded read', () => {
    const repo = makeRepo()
    const depthNames = Array.from({ length: 30 }, (_, index) => `d${index}`)
    for (let depth = 1; depth < depthNames.length; depth += 1) {
      write(repo, `${depthNames.slice(0, depth).join('/')}/AGENTS.md`, '')
    }
    write(repo, `${depthNames.join('/')}/AGENTS.md`, 'x'.repeat(4 * 1024 * 1024))
    const base = commitAll(repo, 'repeated instruction blobs')
    const report = discoverInstructionScope(createGitReader(repo), {
      baseRef: base,
      headRef: 'HEAD',
      changedPaths: [`${depthNames.join('/')}/routes.ts`],
    })
    assert.equal(report.files.length, 30)
    assert.equal(report.files.filter((file) => file.truncated).length, 1)
  })
  test('a repository root inside a subdirectory still finds the root file', () => {
    const repo = makeRepo()
    write(repo, 'AGENTS.md', '# Root\n')
    write(repo, 'packages/api/AGENTS.md', '# API\n')
    const base = commitAll(repo, 'trusted base')
    write(repo, 'packages/api/routes.ts', 'export const routes = []\n')
    commitAll(repo, 'change')
    const report = discoverInstructionScope(createGitReader(join(repo, 'packages/api')), {
      baseRef: base,
      headRef: 'HEAD',
      changedPaths: ['packages/api/routes.ts'],
    })
    assert.deepEqual(chainFiles(report, chainFor(report, 'packages/api/routes.ts')), ['AGENTS.md', 'packages/api/AGENTS.md'])
  })
})
describe('loadRootInstructions', () => {
  test('returns the workflow argument shape for a regular root file', () => {
    const { base, loaded } = loadRootEntry((repo) => write(repo, 'AGENTS.md', '# Root\n'))
    assert.deepEqual(loaded.instructions, { source: `${base}:AGENTS.md`, content: '# Root\n', truncated: false })
    assert.deepEqual(loaded.diagnostics, [])
  })
  test('returns no instructions when the trusted commit has no root file', () => {
    const { loaded } = loadRootEntry(() => {})
    assert.equal(loaded.instructions, undefined)
    assert.deepEqual(loaded.diagnostics, [])
  })
  test('a symbolic link named AGENTS.md is skipped with a diagnostic', () => {
    const { loaded } = loadRootEntry((repo) => {
      write(repo, 'target.md', '# Symlink target\n')
      symlinkSync('target.md', join(repo, 'AGENTS.md'))
    })
    assert.equal(loaded.instructions, undefined)
    assert.deepEqual(
      loaded.diagnostics.map((diagnostic) => diagnostic.code),
      ['entry-symlink'],
    )
  })
  test('a truncated root file reports content-truncated', () => {
    const { loaded } = loadRootEntry((repo) => write(repo, 'AGENTS.md', 'x'.repeat(24_001)))
    assert.equal(loaded.instructions.truncated, true)
    assert.deepEqual(
      loaded.diagnostics.map((diagnostic) => diagnostic.code),
      ['content-truncated'],
    )
  })
  test('a root file over 4 MiB is skipped with a diagnostic', () => {
    const { loaded } = loadRootEntry((repo) => write(repo, 'AGENTS.md', 'x'.repeat(4 * 1024 * 1024 + 1)))
    assert.equal(loaded.instructions, undefined)
    assert.deepEqual(
      loaded.diagnostics.map((diagnostic) => diagnostic.code),
      ['entry-too-large'],
    )
  })
})
describe('Git failures fail closed', () => {
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
  /** Build a fixture whose PATH routes git through a failure injector. */
  function failingGitFixture() {
    const { repo, base } = repoWithEntry((fixture) => write(fixture, 'AGENTS.md', '# Root\n'))
    const toolDir = mkdtempSync(join(tmpdir(), 'dakar-fake-git-'))
    onTestFinished(() => rmSync(toolDir, { recursive: true, force: true }))
    writeFileSync(
      join(toolDir, 'git'),
      `#!/bin/sh
operation=
for arg in "$@"; do
  case "$arg" in rev-parse|ls-tree|cat-file|diff|merge-base) operation="$arg" ;; esac
done
if [ "$operation" = "$DAKAR_TEST_FAIL_GIT_OPERATION" ]; then
  printf 'injected %s failure\\n' "$operation" >&2
  exit 17
fi
exec "$DAKAR_TEST_REAL_GIT" "$@"
`,
    )
    chmodSync(join(toolDir, 'git'), 0o755)
    return { repo, base, toolDir }
  }
  /** Run `callback` with git routed through the injector for one operation. */
  function withFailingGit(operation, callback) {
    const { repo, base, toolDir } = failingGitFixture()
    const previous = {
      path: process.env.PATH,
      operation: process.env.DAKAR_TEST_FAIL_GIT_OPERATION,
      realGit: process.env.DAKAR_TEST_REAL_GIT,
    }
    process.env.PATH = `${toolDir}:${previous.path}`
    process.env.DAKAR_TEST_FAIL_GIT_OPERATION = operation
    process.env.DAKAR_TEST_REAL_GIT = realGit
    onTestFinished(() => {
      process.env.PATH = previous.path
      if (previous.operation === undefined) delete process.env.DAKAR_TEST_FAIL_GIT_OPERATION
      else process.env.DAKAR_TEST_FAIL_GIT_OPERATION = previous.operation
      if (previous.realGit === undefined) delete process.env.DAKAR_TEST_REAL_GIT
      else process.env.DAKAR_TEST_REAL_GIT = previous.realGit
    })
    callback({ repo, base })
  }
  const cases = [
    {
      operation: 'rev-parse',
      prefix: /^cannot resolve trusted review base /u,
      run: (repo, base) => loadRootInstructions(createGitReader(repo), base),
    },
    {
      operation: 'ls-tree',
      prefix: /^cannot inspect [0-9a-f]{40}:AGENTS\.md:/u,
      run: (repo, base) => loadRootInstructions(createGitReader(repo), base),
    },
    {
      operation: 'cat-file',
      prefix: /^cannot read [0-9a-f]{40}:AGENTS\.md:/u,
      run: (repo, base) => loadRootInstructions(createGitReader(repo), base),
    },
    {
      operation: 'diff',
      prefix: /^cannot inspect [0-9a-f]{40}:AGENTS\.md:/u,
      run: (repo, base) =>
        discoverInstructionScope(createGitReader(repo), { baseRef: base, headRef: 'HEAD', changedPaths: ['src/a.ts'] }),
    },
  ]
  for (const { operation, prefix, run } of cases) {
    test(`${operation} failure fails closed with the documented prefix`, () => {
      withFailingGit(operation, ({ repo, base }) => {
        assert.throws(
          () => run(repo, base),
          (error) => {
            assert.match(error.message, prefix)
            assert.match(error.message, new RegExp(`injected ${operation} failure`, 'u'))
            return true
          },
        )
      })
    })
  }
})

/**
 * Table tests for the instruction-scope policy and its diagnostic contract.
 *
 * ADR 0004 fixes one diagnostic per structural anomaly, with stable codes and
 * SARIF rule identifiers. These cases pin every code, the segment-wise
 * applicability example from the design, malformed paths, renames, and the
 * decoding bounds.
 *
 * @module
 */

import assert from 'node:assert/strict'
import { describe, test } from 'bun:test'

import {
  classifyTreeEntries,
  decodeInstructionContent,
  INSTRUCTION_FILE_NAME,
  instructionDirectories,
  MAX_INSTRUCTION_BLOB_BYTES,
  MAX_INSTRUCTION_CHARS,
  resolveInstructionScope,
} from '../src/workflows/dakar-review/instruction-scope.ts'

/** Build one accepted instruction file value. */
function instructionFile(path, content = 'trusted text', truncated = false) {
  const segments = path.split('/')
  segments.pop()
  return { path, scope: { kind: 'directory', segments }, objectId: `oid:${path}`, content, truncated }
}

/** Build one change set value. */
function changeSet({ paths = [], renames = [], instructionChanges = [] } = {}) {
  return { paths, renames, instructionChanges }
}

/** Repository-relative paths of a chain's files, root first. */
function chainFiles(report, chain) {
  return chain.fileIndices.map((index) => report.files[index].path)
}

/** The single chain whose paths include `path`. */
function chainFor(report, path) {
  return report.chains.find((chain) => chain.paths.includes(path))
}

/** Diagnostics for one code. */
function diagnosticsFor(report, code) {
  return report.diagnostics.filter((diagnostic) => diagnostic.code === code)
}

describe('constants', () => {
  test('pin the instruction file name and bounds', () => {
    assert.equal(INSTRUCTION_FILE_NAME, 'AGENTS.md')
    assert.equal(MAX_INSTRUCTION_CHARS, 24_000)
    assert.equal(MAX_INSTRUCTION_BLOB_BYTES, 4 * 1024 * 1024)
  })
})

describe('classifyTreeEntries', () => {
  const cases = [
    {
      name: 'a regular file is accepted',
      entry: { path: 'AGENTS.md', kind: 'regular-file', objectId: 'a' },
      accepted: true,
      code: undefined,
    },
    {
      name: 'an executable file is accepted',
      entry: { path: 'packages/api/AGENTS.md', kind: 'regular-file', objectId: 'b' },
      accepted: true,
      code: undefined,
    },
    {
      name: 'a symbolic link is reported',
      entry: { path: 'packages/api/AGENTS.md', kind: 'symlink', objectId: 'c' },
      accepted: false,
      code: 'entry-symlink',
    },
    {
      name: 'a directory is reported',
      entry: { path: 'packages/api/AGENTS.md', kind: 'directory', objectId: 'd' },
      accepted: false,
      code: 'entry-not-blob',
    },
    {
      name: 'a submodule is reported',
      entry: { path: 'packages/api/AGENTS.md', kind: 'other', objectId: 'e' },
      accepted: false,
      code: 'entry-not-blob',
    },
    {
      name: 'a lower-case variant is reported',
      entry: { path: 'packages/web/agents.md', kind: 'regular-file', objectId: 'f' },
      accepted: false,
      code: 'name-case-variant',
    },
    {
      name: 'an upper-case variant is reported',
      entry: { path: 'packages/web/Agents.md', kind: 'regular-file', objectId: 'g' },
      accepted: false,
      code: 'name-case-variant',
    },
  ]

  for (const { name, entry, accepted, code } of cases) {
    test(name, () => {
      const result = classifyTreeEntries([entry])
      assert.equal(result.accepted.length, accepted ? 1 : 0)
      if (accepted) assert.deepEqual(result.accepted[0], entry)
      else {
        assert.equal(result.diagnostics.length, 1)
        assert.equal(result.diagnostics[0].code, code)
        assert.equal(result.diagnostics[0].path, entry.path)
        assert.equal(result.diagnostics[0].ruleId, `dakar/instruction/${code}`)
      }
    })
  }

  test('unrelated entries are ignored', () => {
    const entries = [
      { path: 'README.md', kind: 'regular-file', objectId: 'h' },
      { path: 'AGENTS.md.bak', kind: 'regular-file', objectId: 'i' },
      { path: 'packages/api/AGENTS.md', kind: 'regular-file', objectId: 'j' },
    ]
    const result = classifyTreeEntries(entries)
    assert.deepEqual(result.diagnostics, [])
    assert.equal(result.accepted.length, 1)
  })

  test('diagnostic severity comes from the code table', () => {
    const result = classifyTreeEntries([
      { path: 'a/agents.md', kind: 'regular-file', objectId: 'k' },
      { path: 'b/AGENTS.md', kind: 'symlink', objectId: 'l' },
    ])
    assert.equal(result.diagnostics[0].severity, 'note')
    assert.equal(result.diagnostics[1].severity, 'warning')
  })
})

describe('instructionDirectories', () => {
  test('includes the root and every ancestor directory', () => {
    const changes = changeSet({ paths: ['packages/api/src/routes.ts', 'README.md'] })
    const { directories, unresolvable } = instructionDirectories(changes)
    assert.deepEqual(directories, ['', 'packages', 'packages/api', 'packages/api/src'])
    assert.equal(unresolvable, 0)
  })

  test('includes rename endpoints', () => {
    const changes = changeSet({
      paths: ['crypto-v2/sign.ts'],
      renames: [{ from: 'packages/crypto/sign.ts', to: 'crypto-v2/sign.ts' }],
    })
    assert.deepEqual(instructionDirectories(changes).directories, ['', 'crypto-v2', 'packages', 'packages/crypto'])
  })

  test('counts malformed paths once and still lists the root', () => {
    const changes = changeSet({ paths: ['/abs.ts', 'a//b.ts', '/abs.ts'] })
    const { directories, unresolvable } = instructionDirectories(changes)
    assert.deepEqual(directories, [''])
    assert.equal(unresolvable, 2)
  })

  test('an empty change set lists nothing', () => {
    assert.deepEqual(instructionDirectories(changeSet()), { directories: [], unresolvable: 0 })
  })
})

describe('decodeInstructionContent', () => {
  const encoder = new TextEncoder()

  test('keeps text at the exact code-unit limit', () => {
    const result = decodeInstructionContent(encoder.encode('a'.repeat(MAX_INSTRUCTION_CHARS)))
    assert.equal(result.truncated, false)
    assert.equal(result.content.length, MAX_INSTRUCTION_CHARS)
    assert.equal(result.invalidUtf8, false)
  })

  test('truncates one code unit over the limit', () => {
    const result = decodeInstructionContent(encoder.encode('a'.repeat(MAX_INSTRUCTION_CHARS + 1)))
    assert.equal(result.truncated, true)
    assert.equal(result.content.length, MAX_INSTRUCTION_CHARS)
  })

  test('counts UTF-16 code units rather than code points', () => {
    const emoji = '😀'.repeat(MAX_INSTRUCTION_CHARS / 2)
    const atLimit = decodeInstructionContent(encoder.encode(emoji))
    assert.equal(atLimit.truncated, false)
    const overLimit = decodeInstructionContent(encoder.encode(`${emoji}😀`))
    assert.equal(overLimit.truncated, true)
    assert.equal(overLimit.content.length, MAX_INSTRUCTION_CHARS)
  })

  test('preserves a leading UTF-8 BOM', () => {
    const result = decodeInstructionContent(encoder.encode('\uFEFF# Root\n'))
    assert.equal(result.content, '\uFEFF# Root\n')
    assert.equal(result.invalidUtf8, false)
    assert.equal(result.truncated, false)
  })

  test('counts a BOM towards the truncation limit', () => {
    const result = decodeInstructionContent(encoder.encode(`\uFEFF${'x'.repeat(MAX_INSTRUCTION_CHARS)}`))
    assert.equal(result.truncated, true)
    assert.equal(result.content.length, MAX_INSTRUCTION_CHARS)
    assert.equal(result.content.charAt(0), '\uFEFF')
  })

  test('replaces invalid UTF-8 and reports it', () => {
    const result = decodeInstructionContent(new Uint8Array([0x61, 0xff, 0x62]))
    assert.equal(result.content, 'a�b')
    assert.equal(result.invalidUtf8, true)
    assert.equal(result.truncated, false)
  })

  test('accepts valid multi-byte UTF-8', () => {
    const result = decodeInstructionContent(encoder.encode('café — naïve'))
    assert.equal(result.content, 'café — naïve')
    assert.equal(result.invalidUtf8, false)
  })
})

describe('resolveInstructionScope', () => {
  test('the design example resolves segment-wise chains', () => {
    const files = [
      instructionFile('AGENTS.md'),
      instructionFile('packages/api/AGENTS.md'),
      instructionFile('packages/api/src/AGENTS.md'),
    ]
    const changes = changeSet({
      paths: ['packages/api/src/routes.ts', 'packages/api-client/index.ts', 'packages/web/app.tsx'],
    })
    const report = resolveInstructionScope('base-sha', files, changes, [])

    assert.deepEqual(
      report.files.map((file) => file.path),
      ['AGENTS.md', 'packages/api/AGENTS.md', 'packages/api/src/AGENTS.md'],
    )
    assert.deepEqual(chainFiles(report, chainFor(report, 'packages/api/src/routes.ts')), [
      'AGENTS.md',
      'packages/api/AGENTS.md',
      'packages/api/src/AGENTS.md',
    ])
    assert.deepEqual(chainFiles(report, chainFor(report, 'packages/api-client/index.ts')), ['AGENTS.md'])
    assert.deepEqual(chainFiles(report, chainFor(report, 'packages/web/app.tsx')), ['AGENTS.md'])
    assert.deepEqual(report.diagnostics, [])
    assert.equal(report.trustedCommit, 'base-sha')
  })

  test('files are ordered by depth then path regardless of input order', () => {
    const files = [
      instructionFile('packages/web/AGENTS.md'),
      instructionFile('packages/api/AGENTS.md'),
      instructionFile('AGENTS.md'),
    ]
    const report = resolveInstructionScope('base-sha', files, changeSet({ paths: ['x.ts'] }), [])
    assert.deepEqual(
      report.files.map((file) => file.path),
      ['AGENTS.md', 'packages/api/AGENTS.md', 'packages/web/AGENTS.md'],
    )
  })

  test('a deleted path keeps the chain of its old location', () => {
    const files = [instructionFile('AGENTS.md'), instructionFile('packages/api/AGENTS.md')]
    const report = resolveInstructionScope('base-sha', files, changeSet({ paths: ['packages/api/removed.ts'] }), [])
    assert.deepEqual(chainFiles(report, chainFor(report, 'packages/api/removed.ts')), [
      'AGENTS.md',
      'packages/api/AGENTS.md',
    ])
  })

  test('a rename between chains reports path-scope-changed on the destination', () => {
    const files = [instructionFile('AGENTS.md'), instructionFile('packages/crypto/AGENTS.md')]
    const changes = changeSet({
      paths: ['packages/crypto/sign.ts', 'crypto-v2/sign.ts'],
      renames: [{ from: 'packages/crypto/sign.ts', to: 'crypto-v2/sign.ts' }],
    })
    const report = resolveInstructionScope('base-sha', files, changes, [])
    const changed = diagnosticsFor(report, 'path-scope-changed')
    assert.equal(changed.length, 1)
    assert.equal(changed[0].path, 'crypto-v2/sign.ts')
    assert.equal(changed[0].severity, 'warning')
    assert.equal(changed[0].ruleId, 'dakar/instruction/path-scope-changed')
    assert.deepEqual(chainFiles(report, chainFor(report, 'crypto-v2/sign.ts')), ['AGENTS.md'])
  })

  test('a rename inside one chain reports nothing', () => {
    const files = [instructionFile('AGENTS.md'), instructionFile('packages/api/AGENTS.md')]
    const changes = changeSet({
      paths: ['packages/api/a.ts', 'packages/api/b.ts'],
      renames: [{ from: 'packages/api/a.ts', to: 'packages/api/b.ts' }],
    })
    assert.deepEqual(resolveInstructionScope('base-sha', files, changes, []).diagnostics, [])
  })

  test('a changed instruction file keeps its trusted version and warns', () => {
    const files = [instructionFile('AGENTS.md'), instructionFile('packages/api/AGENTS.md')]
    const changes = changeSet({
      paths: ['packages/api/AGENTS.md'],
      instructionChanges: ['packages/api/AGENTS.md'],
    })
    const report = resolveInstructionScope('base-sha', files, changes, [])
    assert.deepEqual(chainFiles(report, chainFor(report, 'packages/api/AGENTS.md')), [
      'AGENTS.md',
      'packages/api/AGENTS.md',
    ])
    const changed = diagnosticsFor(report, 'range-instruction-changed')
    assert.equal(changed.length, 1)
    assert.equal(changed[0].path, 'packages/api/AGENTS.md')
  })

  test('instruction changes are matched in any letter case', () => {
    const changes = changeSet({ paths: ['a/agents.md'], instructionChanges: ['a/agents.md', 'b/notes.md'] })
    const report = resolveInstructionScope('base-sha', [], changes, [])
    assert.deepEqual(
      diagnosticsFor(report, 'range-instruction-changed').map((diagnostic) => diagnostic.path),
      ['a/agents.md'],
    )
  })

  test('duplicate diagnostics collapse to one', () => {
    const diagnostics = [
      { code: 'entry-too-large', severity: 'warning', ruleId: 'dakar/instruction/entry-too-large', path: 'a/AGENTS.md' },
    ]
    const report = resolveInstructionScope('base-sha', [], changeSet({ paths: ['x.ts'] }), [
      ...diagnostics,
      ...diagnostics,
    ])
    assert.equal(diagnosticsFor(report, 'entry-too-large').length, 1)
  })

  test('diagnostics are sorted by code and then path', () => {
    const files = [instructionFile('b/AGENTS.md', 'text', true)]
    const changes = changeSet({
      paths: ['a//bad.ts', 'b/AGENTS.md'],
      instructionChanges: ['b/AGENTS.md'],
    })
    const supplied = [
      { code: 'entry-symlink', severity: 'warning', ruleId: 'dakar/instruction/entry-symlink', path: 'b/AGENTS.md' },
      { code: 'content-invalid-utf8', severity: 'warning', ruleId: 'dakar/instruction/content-invalid-utf8', path: 'b/AGENTS.md' },
    ]
    const report = resolveInstructionScope('base-sha', files, changes, supplied)
    const codes = report.diagnostics.map((diagnostic) => diagnostic.code)
    assert.deepEqual(codes, [
      'content-invalid-utf8',
      'content-truncated',
      'entry-symlink',
      'path-unresolvable',
      'range-instruction-changed',
    ])
    assert.equal(diagnosticsFor(report, 'path-unresolvable')[0].count, 1)
  })

  test('truncated files produce exactly one content-truncated diagnostic', () => {
    const files = [instructionFile('AGENTS.md', 'text', true), instructionFile('packages/api/AGENTS.md', 'text', false)]
    const report = resolveInstructionScope('base-sha', files, changeSet({ paths: ['src/a.ts'] }), [])
    const truncated = diagnosticsFor(report, 'content-truncated')
    assert.equal(truncated.length, 1)
    assert.equal(truncated[0].path, 'AGENTS.md')
    assert.equal(truncated[0].severity, 'note')
  })

  test('malformed paths keep the root chain and are counted once', () => {
    const files = [instructionFile('AGENTS.md')]
    const malformed = ['/abs.ts', 'a//b.ts', 'a/./b.ts', 'a/../b.ts', 'a\\b.ts', '"caf\\303\\251.ts"']
    const report = resolveInstructionScope('base-sha', files, changeSet({ paths: malformed }), [])
    for (const path of malformed) {
      assert.deepEqual(chainFiles(report, chainFor(report, path)), ['AGENTS.md'])
    }
    const counted = diagnosticsFor(report, 'path-unresolvable')
    assert.equal(counted.length, 1)
    assert.equal(counted[0].count, malformed.length)
  })

  test('a malformed path does not produce a scope change', () => {
    const changes = changeSet({ renames: [{ from: '/abs.ts', to: 'packages/api/a.ts' }] })
    const report = resolveInstructionScope('base-sha', [], changes, [])
    assert.equal(diagnosticsFor(report, 'path-scope-changed').length, 0)
    assert.equal(diagnosticsFor(report, 'path-unresolvable').length, 1)
  })

  test('an empty catalogue yields chains with no files', () => {
    const report = resolveInstructionScope('base-sha', [], changeSet({ paths: ['packages/api/a.ts'] }), [])
    assert.deepEqual(report.files, [])
    assert.deepEqual(report.chains, [{ fileIndices: [], paths: ['packages/api/a.ts'] }])
  })

  test('paths sharing a chain are grouped and sorted', () => {
    const files = [instructionFile('AGENTS.md')]
    const changes = changeSet({ paths: ['b.ts', 'a.ts'] })
    const report = resolveInstructionScope('base-sha', files, changes, [])
    assert.deepEqual(report.chains, [{ fileIndices: [0], paths: ['a.ts', 'b.ts'] }])
  })

  test('the report and its members are frozen', () => {
    const report = resolveInstructionScope('base-sha', [instructionFile('AGENTS.md')], changeSet({ paths: ['a.ts'] }), [])
    assert.equal(Object.isFrozen(report), true)
    assert.equal(Object.isFrozen(report.files), true)
    assert.equal(Object.isFrozen(report.files[0]), true)
    assert.equal(Object.isFrozen(report.files[0].scope.segments), true)
    assert.equal(Object.isFrozen(report.chains), true)
    assert.equal(Object.isFrozen(report.chains[0]), true)
    assert.equal(Object.isFrozen(report.chains[0].paths), true)
    assert.equal(Object.isFrozen(report.diagnostics), true)
  })
})

/**
 * Pin the harvester's file layer: atomic replacement and the record and
 * corpus writes.
 *
 * Each case works in a throwaway directory and contacts neither GitHub nor Git.
 *
 * @module
 */

import assert from 'node:assert/strict'
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, onTestFinished, test } from 'bun:test'

import { jsonText, writeFileAtomic, writeRecord } from '../scripts/coderabbit-record-store.mjs'

/** Make a directory that is removed when the test finishes. */
function scratch() {
  const dir = mkdtempSync(join(tmpdir(), 'dakar-rounds-store-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

describe('writeFileAtomic', () => {
  test('replaces a file and leaves no temporary file behind', () => {
    const dir = scratch()
    const path = join(dir, 'corpus.json')
    writeFileSync(path, 'old\n')

    writeFileAtomic(path, 'new\n')

    assert.equal(readFileSync(path, 'utf8'), 'new\n')
    assert.deepEqual(readdirSync(dir), ['corpus.json'])
  })

  test('replaces a symlink rather than writing through it', () => {
    const dir = scratch()
    const sentinel = join(dir, 'sentinel')
    const path = join(dir, 'corpus.json')
    writeFileSync(sentinel, 'untouched\n')
    symlinkSync(sentinel, path)

    writeFileAtomic(path, 'new\n')

    assert.equal(readFileSync(sentinel, 'utf8'), 'untouched\n')
    assert.equal(lstatSync(path).isSymbolicLink(), false)
    assert.equal(lstatSync(path).isFile(), true)
    assert.equal(readFileSync(path, 'utf8'), 'new\n')
  })

  test('throws, removes its temporary file and leaves the target alone when it cannot rename', () => {
    const dir = scratch()
    const target = join(dir, 'occupied')
    mkdirSync(target)
    writeFileSync(join(target, 'keep'), 'kept\n')

    assert.throws(() => writeFileAtomic(target, 'text\n'))

    assert.deepEqual(readdirSync(dir), ['occupied'])
    assert.equal(readFileSync(join(target, 'keep'), 'utf8'), 'kept\n')
  })
})

describe('writeRecord', () => {
  const round = { repo: 'example/widget', owner: 'example', name: 'widget', pr: 7 }
  const record = { repo: 'example/widget', pr: 7, round: { sizeTier: 'small', base: 'b', head: 'h' } }

  test('writes the record and pins it, leaving only those two files', () => {
    const dir = scratch()
    const paths = { recordsDir: join(dir, 'records'), corpus: join(dir, 'corpus.json') }
    writeFileSync(paths.corpus, '[]\n')

    writeRecord(paths, round, record)

    assert.equal(readFileSync(join(paths.recordsDir, 'widget-pr-7.json'), 'utf8'), jsonText(record))
    assert.deepEqual(JSON.parse(readFileSync(paths.corpus, 'utf8')), [
      { tier: 'cr-round-small', repo: 'example/widget', pr: 7, base: 'b', head: 'h' },
    ])
    assert.deepEqual(readdirSync(dir).toSorted(), ['corpus.json', 'records'])
    assert.deepEqual(readdirSync(paths.recordsDir), ['widget-pr-7.json'])
  })
})

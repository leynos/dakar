/**
 * Hold the committed round records, `scripts/live-corpus.json`, and the README
 * table to each other.
 *
 * These cases read the files under `evals/coderabbit-rounds/` and assert
 * file-level consistency: every record has exactly one corpus entry and the
 * reverse, no recorded explanation comes from a revision that names a later
 * commit, every record has its checks and findings that name their review, and the
 * README table is what the records render to. The parsing rules have their own
 * tests, which read no committed files.
 *
 * @module
 */

import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, test } from 'bun:test'

import { corpusEntryFor } from '../scripts/coderabbit-corpus.mjs'
import { renderRoundsTable } from '../scripts/rounds-table.mjs'

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const RECORDS_DIR = join(ROOT, 'evals', 'coderabbit-rounds')

describe('committed corpus', () => {
  const records = readdirSync(RECORDS_DIR)
    .filter((file) => file.endsWith('.json'))
    .map((file) => ({ file, record: JSON.parse(readFileSync(join(RECORDS_DIR, file), 'utf8')) }))
  const corpus = JSON.parse(readFileSync(join(ROOT, 'scripts', 'live-corpus.json'), 'utf8'))
  const rounds = corpus.filter((entry) => entry.tier.startsWith('cr-round-'))

  test('every record has exactly one matching corpus entry, and the reverse', () => {
    assert.equal(rounds.length, records.length)
    for (const { file, record } of records) {
      assert.equal(file, `${record.repo.split('/')[1]}-pr-${record.pr}.json`)
      const matches = corpus.filter((entry) => entry.repo === record.repo && entry.pr === record.pr)
      assert.deepEqual(matches, [corpusEntryFor(record)], file)
    }
  })

  test('no recorded check explanation is drawn from a revision that names a later commit', () => {
    for (const { file, record } of records) {
      const { revisionEditedAt, supersededAt, nextRoundStartedAt } = record.coderabbit.summaryComment
      for (const end of [supersededAt, nextRoundStartedAt].filter(Boolean)) {
        assert.ok(revisionEditedAt < end, file)
      }
    }
  })

  test('every record has a pre-merge table, a review on its head, and consistent file counts', () => {
    for (const { file, record } of records) {
      assert.ok(record.coderabbit.premergeChecks.length > 0, file)
      assert.equal(record.coderabbit.review.commit, record.round.head, file)
      assert.equal(record.round.changedFiles, Object.values(record.round.fileKinds).reduce((a, b) => a + b, 0), file)
    }
  })

  test('every finding names the review that produced it: the one the record selected', () => {
    for (const { file, record } of records) {
      for (const finding of record.coderabbit.findings) {
        assert.equal(finding.reviewId, record.coderabbit.review.id, `${file} ${finding.id}`)
      }
    }
  })

  test('every finding records a severity and a title that is not a metadata banner', () => {
    for (const { file, record } of records) {
      for (const finding of record.coderabbit.findings) {
        assert.ok(finding.title !== '' && !finding.title.includes('**') && !finding.title.includes(' | '), `${file} ${finding.id}`)
        assert.ok(['critical', 'major', 'minor', 'trivial'].includes(finding.severity), `${file} ${finding.id}`)
      }
    }
  })

  test('the README table matches the records', () => {
    const readme = readFileSync(join(RECORDS_DIR, 'README.md'), 'utf8')

    assert.ok(readme.includes(renderRoundsTable(records.map(({ record }) => record))))
  })
})

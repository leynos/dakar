/**
 * Pin how CodeRabbit's summary comment and inline findings are read.
 *
 * The cases cover choosing the summary-comment revision that holds a round's
 * final pre-merge table (with property tests over generated edit histories),
 * parsing that table and its full-detail sections, and parsing inline finding
 * headers in each format CodeRabbit has used. They read no committed records,
 * and GitHub is never contacted.
 *
 * @module
 */

import assert from 'node:assert/strict'
import { describe, test } from 'bun:test'
import fc from 'fast-check'

import { parseFindingHeader, parsePremergeChecks } from '../scripts/coderabbit-comments.mjs'
import { namesCommit, reviewRange, roundRevision } from '../scripts/coderabbit-round-record.mjs'
import { BASE, HEAD, JSON_NULL, NEXT_HEAD, startMarker, tableRevision } from './helpers/coderabbit-fixtures.mjs'

describe('roundRevision', () => {
  const firstTable = tableRevision([['Testing (Overall)', 'Error', 'Missing tests.']])
  const secondTable = tableRevision([['Testing (Overall)', 'Passed', 'Tests added.']])
  const revisions = [
    { editedAt: '2026-12-01T10:00:00Z', body: 'Summary placeholder.' },
    { editedAt: '2026-12-01T10:01:00Z', body: startMarker(BASE, HEAD) },
    { editedAt: '2026-12-01T10:05:00Z', body: firstTable },
    { editedAt: '2026-12-01T10:06:00Z', body: `${firstTable}\nWalkthrough updated.` },
    { editedAt: '2026-12-01T11:00:00Z', body: startMarker(HEAD, NEXT_HEAD, firstTable) },
    { editedAt: '2026-12-01T11:05:00Z', body: secondTable },
  ]

  test('takes the last table before the next round starts', () => {
    const position = roundRevision(revisions.toReversed(), HEAD)

    assert.equal(position.roundStartedAt, '2026-12-01T10:01:00Z')
    assert.equal(position.nextRoundStartedAt, '2026-12-01T11:00:00Z')
    assert.equal(position.recordedBase, BASE)
    assert.equal(position.revision.editedAt, '2026-12-01T10:06:00Z')
  })

  test('never takes a start marker, which still carries the previous table', () => {
    const position = roundRevision(revisions, NEXT_HEAD)

    assert.equal(position.revision.editedAt, '2026-12-01T11:05:00Z')
    assert.equal(parsePremergeChecks(position.revision.body)[0].status, 'passed')
  })

  test('reports no revision when the head never started a round', () => {
    const position = roundRevision(revisions, 'd'.repeat(40))

    assert.equal(position.revision, JSON_NULL)
    assert.equal(position.recordedBase, JSON_NULL)
  })

  test('reports no revision when the round never produced a table', () => {
    const position = roundRevision([{ editedAt: '2026-12-01T10:01:00Z', body: startMarker(BASE, HEAD) }], HEAD)

    assert.equal(position.roundStartedAt, '2026-12-01T10:01:00Z')
    assert.equal(position.revision, JSON_NULL)
  })

  test('closes the window at the first revision that names a later commit', () => {
    const paused = `${firstTable}\n> - Last reviewed commit: ${HEAD}\n> - Latest commit, not reviewed: ${NEXT_HEAD}`
    const reassessed = tableRevision([['Testing (Overall)', 'Passed', `Tests at head ${NEXT_HEAD.slice(0, 7)}.`]])
    const history = [
      { editedAt: '2026-12-01T10:01:00Z', body: startMarker(BASE, HEAD) },
      { editedAt: '2026-12-01T10:05:00Z', body: firstTable },
      { editedAt: '2026-12-01T10:30:00Z', body: paused },
      { editedAt: '2026-12-01T10:40:00Z', body: reassessed },
    ]

    const position = roundRevision(history, HEAD, [NEXT_HEAD])

    assert.equal(position.supersededAt, '2026-12-01T10:30:00Z')
    assert.equal(position.nextRoundStartedAt, JSON_NULL)
    assert.equal(position.revision.editedAt, '2026-12-01T10:05:00Z')
    assert.equal(roundRevision(history, HEAD).revision.editedAt, '2026-12-01T10:40:00Z')
  })

  test('names a commit by its full identifier or a seven-digit abbreviation', () => {
    assert.ok(namesCommit(`at ${NEXT_HEAD}`, [NEXT_HEAD]))
    assert.ok(namesCommit('the head (ccccccc) passes', [NEXT_HEAD]))
    assert.ok(!namesCommit('the head (cccccc) passes', [NEXT_HEAD]))
    assert.ok(!namesCommit(`hash ${'c'.repeat(7)}d`, [NEXT_HEAD]))
    assert.ok(!namesCommit(`at ${NEXT_HEAD}`, []))
  })

  test('reads the reviewed range only from full commit identifiers', () => {
    assert.deepEqual(reviewRange(startMarker(BASE, HEAD)), { base: BASE, head: HEAD })
    assert.equal(reviewRange('between abc1234 and def5678'), undefined)
  })
})

describe('roundRevision properties', () => {
  const commit = fc.stringMatching(/^[0-9a-f]{40}$/u)
  /** One revision after the round starts: a table, a later-commit notice, or another round's start. */
  const event = fc.constantFrom('table', 'empty', 'later', 'otherStart')
  const history = fc.record({
    before: fc.array(fc.constantFrom('table', 'empty'), { maxLength: 3 }),
    after: fc.array(event, { maxLength: 12 }),
    head: commit,
    later: commit,
    other: commit,
    order: fc.array(fc.nat(), { minLength: 20, maxLength: 20 }),
  })

  /** The edit time of the generated revision at an index. */
  const editedAtIndex = (index) => `2026-12-01T10:${String(index).padStart(2, '0')}:00Z`

  /** Turn generated events into timestamped revisions. */
  function revisionsOf({ before, after, head, later, other }) {
    const bodies = [
      ...before.map((kind) => (kind === 'table' ? tableRevision([['Title check', 'Passed', 'Earlier.']]) : 'Summary.')),
      startMarker(BASE, head),
      ...after.map((kind) =>
        ({
          table: tableRevision([['Title check', 'Passed', 'Fine.']]),
          empty: 'Walkthrough only.',
          later: `${tableRevision([['Title check', 'Failed', 'Later.']])}\nLatest commit, not reviewed: ${later}`,
          otherStart: startMarker(BASE, other),
        })[kind],
      ),
    ]
    return bodies.map((body, index) => ({ editedAt: editedAtIndex(index), body }))
  }

  /**
   * Work out the expected revision from the generated events alone: the last
   * table after the round starts and before the first event that names a later
   * commit or starts another round.
   */
  function expectedEditedAt({ before, after }) {
    const stop = after.findIndex((kind) => kind === 'later' || kind === 'otherStart')
    const window = stop === -1 ? after : after.slice(0, stop)
    const last = window.lastIndexOf('table')
    return last === -1 ? JSON_NULL : editedAtIndex(before.length + 1 + last)
  }

  test('the selected revision is the last eligible table of the window, and absent only when there is none', () => {
    fc.assert(
      fc.property(history, (generated) => {
        fc.pre(new Set([generated.head, generated.later, generated.other]).size === 3)
        const position = roundRevision(revisionsOf(generated), generated.head, [generated.later])
        assert.equal(position.revision?.editedAt ?? JSON_NULL, expectedEditedAt(generated))
      }),
    )
  })

  test('the selected revision lies in the window, names no range or later commit, and has a table', () => {
    fc.assert(
      fc.property(history, (generated) => {
        fc.pre(new Set([generated.head, generated.later, generated.other]).size === 3)
        const position = roundRevision(revisionsOf(generated), generated.head, [generated.later])
        fc.pre(position.revision !== JSON_NULL)
        const ends = [position.nextRoundStartedAt, position.supersededAt].filter(Boolean)
        return (
          position.revision.editedAt > position.roundStartedAt &&
          ends.every((end) => position.revision.editedAt < end) &&
          reviewRange(position.revision.body) === undefined &&
          !namesCommit(position.revision.body, [generated.later]) &&
          parsePremergeChecks(position.revision.body).length > 0
        )
      }),
    )
  })

  test('the result does not depend on the order of the input', () => {
    fc.assert(
      fc.property(history, (generated) => {
        const revisions = revisionsOf(generated)
        const shuffled = revisions
          .map((revision, index) => ({ revision, key: generated.order[index % generated.order.length] * 100 + index }))
          .toSorted((left, right) => left.key - right.key)
          .map(({ revision }) => revision)
        const expected = roundRevision(revisions, generated.head, [generated.later])
        assert.deepEqual(roundRevision(shuffled, generated.head, [generated.later]), expected)
      }),
    )
  })

  test('a commit is named by any prefix of seven or more digits, and never by a shorter one', () => {
    fc.assert(
      fc.property(commit, fc.integer({ min: 1, max: 40 }), (oid, length) => {
        const prefix = oid.slice(0, length)
        return namesCommit(`see ${prefix} here`, [oid]) === length >= 7
      }),
    )
  })
})

describe('parsePremergeChecks', () => {
  const details = `
<details>
<summary><strong>Full details: Testing (Overall)</strong></summary>
<dl><dd>

**Explanation**

The change adds behaviour without a test.
It needs one.

**Resolution**

Add a test.

</dd></dl>
</details>`

  test('reads status images and prefers the full explanation and resolution', () => {
    const checks = parsePremergeChecks(
      tableRevision(
        [
          ['Testing (Overall)', 'Error', 'The change adds behaviour…'],
          ['**Title check**', 'Passed', 'The <code>title</code> fits.'],
          ['Observability', 'Warning', 'Logs are thin.'],
          ['Unit Architecture', 'Inconclusive', 'Could not decide.'],
        ],
        details,
      ),
    )

    assert.deepEqual(checks, [
      {
        name: 'Testing (Overall)',
        status: 'failed',
        explanation: 'The change adds behaviour without a test.\nIt needs one.',
        explanationSource: 'details',
        resolution: 'Add a test.',
      },
      {
        name: 'Title check',
        status: 'passed',
        explanation: 'The title fits.',
        explanationSource: 'table',
        resolution: JSON_NULL,
      },
      {
        name: 'Observability',
        status: 'warning',
        explanation: 'Logs are thin.',
        explanationSource: 'table',
        resolution: JSON_NULL,
      },
      {
        name: 'Unit Architecture',
        status: 'inconclusive',
        explanation: 'Could not decide.',
        explanationSource: 'table',
        resolution: JSON_NULL,
      },
    ])
  })

  test('reads full details whose summary has no strong element', () => {
    const plain = details.replace('<summary><strong>Full details: Testing (Overall)</strong></summary>', '<summary>Full details: Testing (Overall)</summary>')
    const [check] = parsePremergeChecks(tableRevision([['Testing (Overall)', 'Error', 'The change adds…']], plain))

    assert.equal(check.explanationSource, 'details')
    assert.equal(check.resolution, 'Add a test.')
  })

  test('keeps an escaped pipe in a table cell, and still reads three plain cells', () => {
    const body = 'Pre-merge checks\n\n| Check | Status | Explanation |\n| --- | --- | --- |\n| Title check | ✅ Passed | Accept a \\| b. |\n| Docs | ✅ Passed | Fine. |'

    assert.deepEqual(
      parsePremergeChecks(body).map(({ name, explanation }) => [name, explanation]),
      [
        ['Title check', 'Accept a \\| b.'],
        ['Docs', 'Fine.'],
      ],
    )
  })

  test('keeps a check once when the table is rendered twice', () => {
    const revision = tableRevision([['Title check', 'Passed', 'Fine.']])

    assert.equal(parsePremergeChecks(`${revision}\n${revision}`).length, 1)
  })

  test('reads emoji statuses from older summaries', () => {
    const body = 'Pre-merge checks\n\n| Check | Status | Explanation |\n| --- | --- | --- |\n| Docstring Coverage | ⚠️ Warning | 40% covered. |\n| Title check | ✅ Passed | Fine. |'

    assert.deepEqual(
      parsePremergeChecks(body).map(({ name, status }) => [name, status]),
      [
        ['Docstring Coverage', 'warning'],
        ['Title check', 'passed'],
      ],
    )
  })

  test('keeps literal underscores in a check name and matches its full details', () => {
    const named = details.replaceAll('Testing (Overall)', 'unit_tests')
    const [check] = parsePremergeChecks(tableRevision([['`unit_tests`', 'Error', 'The change adds…']], named))

    assert.equal(check.name, 'unit_tests')
    assert.equal(check.explanationSource, 'details')
    assert.equal(check.resolution, 'Add a test.')
  })

  test('strips only formatting delimiters from a check name', () => {
    const names = ['**Bold check**', '_Emphasised check_', '`Code check`', 'snake_case_check', '**`unit_tests`**']
    const checks = parsePremergeChecks(tableRevision(names.map((name) => [name, 'Passed', 'Fine.'])))

    assert.deepEqual(
      checks.map(({ name }) => name),
      ['Bold check', 'Emphasised check', 'Code check', 'snake_case_check', 'unit_tests'],
    )
  })

  test.each([
    ['the end-of-section marker', '<!-- pre_merge_checks_walkthrough_end -->'],
    ['the tips footer', '<!-- tips_start -->'],
    ['the next heading', '### Walkthrough'],
  ])('stops reading checks at %s', (_name, end) => {
    const walkthrough = '| Build | ![Passed](https://x/pre-merge-checks-passed.svg) | Existing CI |'
    const body = `${tableRevision([['Title check', 'Passed', 'Fine.']])}\n${end}\n${walkthrough}`

    assert.deepEqual(
      parsePremergeChecks(body).map(({ name }) => name),
      ['Title check'],
    )
  })

  test('keeps reading through the headings that group the checks by status', () => {
    const failed = '| Testing (Overall) | ![Error](https://x/pre-merge-checks-error.svg) | Missing tests. |'
    const passed = '| Title check | ![Passed](https://x/pre-merge-checks-passed.svg) | Fine. |'
    const body = `> ## Pre-merge checks failed\n\n### ❌ Failed checks (1 error)\n${failed}\n\n### ✅ Passed checks (1 passed)\n${passed}\n\n## Walkthrough\n| Build | ![Passed](https://x/pre-merge-checks-passed.svg) | CI |`

    assert.deepEqual(
      parsePremergeChecks(body).map(({ name }) => name),
      ['Testing (Overall)', 'Title check'],
    )
  })

  test('returns nothing for a revision without a pre-merge section', () => {
    assert.deepEqual(parsePremergeChecks('| A | ![Passed](x) | y |'), [])
  })
})

describe('parseFindingHeader', () => {
  const header = '<picture><img src="x"></picture> **Minor** · **Functional Correctness** · **Quick win**'

  test('reads the current severity, category, effort, and title', () => {
    const body = `<!-- generated -->\n${header}\n\n**Read declarations from the module docs.**\n\nBody text.`

    assert.deepEqual(parseFindingHeader(body), {
      severity: 'minor',
      category: 'Functional Correctness',
      effort: 'Quick win',
      title: 'Read declarations from the module docs',
    })
  })

  test('skips collapsed evidence between the header and the title', () => {
    const evidence = '<details>\n<summary>Supported by static analysis</summary>\n**Not the title**\n<details><summary>Nested</summary>**Nor this**</details>\n</details>'
    const body = `${header}\n${evidence}\n\n**Expand the module documentation.**`

    assert.equal(parseFindingHeader(body).title, 'Expand the module documentation')
  })

  test('skips an analysis chain that precedes the header', () => {
    const body = `<details>\n<summary>Analysis chain</summary>\n**Script output**\n</details>\n${header}\n**Size the allowance.**`

    assert.equal(parseFindingHeader(body).title, 'Size the allowance')
  })

  test.each([
    [
      '**🎯 Functional Correctness** | **🟡 Minor** | **⚡ Quick win**',
      { severity: 'minor', category: 'Functional Correctness', effort: 'Quick win' },
    ],
    [
      '**🗄️ Data Integrity & Integration** | **🟠 Major** | **⚡ Quick win**',
      { severity: 'major', category: 'Data Integrity & Integration', effort: 'Quick win' },
    ],
    [
      '**🩺 Stability & Availability** | **🔴 Critical** | **🏗️ Heavy lift**',
      { severity: 'critical', category: 'Stability & Availability', effort: 'Heavy lift' },
    ],
  ])('reads a pipe-separated header: %s', (line, fields) => {
    const body = `<!-- coderabbit-ai-generated:v1 -->\n\n${line}\n\n**Preserve the valid fields of a malformed advisory.**\n\nBody text.`

    assert.deepEqual(parseFindingHeader(body), { ...fields, title: 'Preserve the valid fields of a malformed advisory' })
  })

  test('falls back to the older prose format', () => {
    const body = '_⚠️ Potential issue_ | _🟠 Major_\n\n**Guard the empty list**\n\nDetails.'

    assert.deepEqual(parseFindingHeader(body), {
      severity: 'major',
      category: JSON_NULL,
      effort: JSON_NULL,
      title: 'Guard the empty list',
    })
  })
})

/**
 * Pin the rules that reconstruct CodeRabbit review rounds for the corpus.
 *
 * The cases cover:
 *
 * - choosing the summary-comment revision that holds a round's final
 *   pre-merge table;
 * - parsing that table, its full-detail sections, and inline finding headers;
 * - classifying a round's diff;
 * - deciding whether a tag would trigger a workflow;
 * - resolving a round's base with real Git, including a target branch that
 *   moved after the branch point.
 *
 * Consistency cases hold the committed records, `scripts/live-corpus.json` and
 * the README table to each other. GitHub is never contacted.
 *
 * @module
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, onTestFinished, test } from 'bun:test'
import fc from 'fast-check'
import { load as loadYaml } from 'js-yaml'

import {
  buildRoundRecord,
  corpusEntryFor,
  countFileKinds,
  fileKind,
  filterSelects,
  firstReviewBy,
  isCorpusEligible,
  parseFindingHeader,
  parsePremergeChecks,
  pinCorpusEntry,
  planTags,
  renderRoundsTable,
  namesCommit,
  reviewRange,
  roundFindings,
  roundRevision,
  sizeTier,
  tagTriggerReasons,
  toolchainOf,
} from '../scripts/coderabbit-rounds.mjs'
import { describeDiff, laterThan, parseRoundReference, withRoundsTable } from '../scripts/coderabbit-rounds-cli.mjs'

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const RECORDS_DIR = join(ROOT, 'evals', 'coderabbit-rounds')
const BASE = 'a'.repeat(40)
const HEAD = 'b'.repeat(40)
const NEXT_HEAD = 'c'.repeat(40)

/** A status image as CodeRabbit renders it in the pre-merge table. */
const image = (status) =>
  `![${status}](https://storage.googleapis.com/coderabbit_public_assets/pre-merge-checks-${status.toLowerCase()}.svg)`

/** A summary revision holding a pre-merge table with the given rows. */
function tableRevision(rows, details = '') {
  const lines = rows.map(([name, status, text]) => `| ${name} | ${image(status)} | ${text} |`)
  return [
    '<strong>Pre-merge checks</strong>',
    '',
    '| Check name | Status | Explanation |',
    '| :--- | :---: | :--- |',
    ...lines,
    details,
  ].join('\n')
}

/** A summary revision marking the start of a round. */
const startMarker = (base, head, carried = '') =>
  `Reviewing files that changed between ${base} and ${head}.\n${carried}`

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

    assert.equal(position.revision, JSON.parse('null'))
    assert.equal(position.recordedBase, JSON.parse('null'))
  })

  test('reports no revision when the round never produced a table', () => {
    const position = roundRevision([{ editedAt: '2026-12-01T10:01:00Z', body: startMarker(BASE, HEAD) }], HEAD)

    assert.equal(position.roundStartedAt, '2026-12-01T10:01:00Z')
    assert.equal(position.revision, JSON.parse('null'))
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
    assert.equal(position.nextRoundStartedAt, JSON.parse('null'))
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
    return bodies.map((body, index) => ({ editedAt: `2026-12-01T10:${String(index).padStart(2, '0')}:00Z`, body }))
  }

  test('the selected revision lies in the window, names no range or later commit, and has a table', () => {
    fc.assert(
      fc.property(history, (generated) => {
        fc.pre(new Set([generated.head, generated.later, generated.other]).size === 3)
        const revisions = revisionsOf(generated)
        const position = roundRevision(revisions, generated.head, [generated.later])
        if (position.revision === JSON.parse('null')) {
          return true
        }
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

describe('corpus policy', () => {
  test.each([
    [{ visibility: 'PUBLIC', isArchived: false, baseRef: 'main', defaultBranch: 'main' }, true],
    [{ visibility: 'PRIVATE', isArchived: false, baseRef: 'main', defaultBranch: 'main' }, false],
    [{ visibility: 'INTERNAL', isArchived: false, baseRef: 'main', defaultBranch: 'main' }, false],
    [{ visibility: 'PUBLIC', isArchived: true, baseRef: 'main', defaultBranch: 'main' }, false],
    [{ visibility: 'PUBLIC', isArchived: false, baseRef: 'feature', defaultBranch: 'main' }, false],
  ])('eligibility of %j is %s', (target, eligible) => {
    assert.equal(isCorpusEligible(target), eligible)
  })

  test('takes the reviewer\'s earliest review that recorded a commit', () => {
    const reviews = [
      { login: 'coderabbitai', submittedAt: '2026-12-01T12:00:00Z', commit: 'c2' },
      { login: 'someone', submittedAt: '2026-12-01T09:00:00Z', commit: 'c0' },
      { login: 'coderabbitai', submittedAt: '2026-12-01T10:00:00Z', commit: JSON.parse('null') },
      { login: 'coderabbitai', submittedAt: '2026-12-01T11:00:00Z', commit: 'c1' },
    ]

    assert.equal(firstReviewBy(reviews, 'coderabbitai').commit, 'c1')
    assert.equal(firstReviewBy(reviews, 'nobody'), undefined)
  })

  test('keeps top-level comments as findings and drops replies', () => {
    const comment = {
      id: 1,
      url: 'u1',
      path: 'src/a.rs',
      startLine: 3,
      line: 5,
      body: '**Major** · **Security** · **Quick win**\n\n**Validate the input.**',
      isReply: false,
    }

    assert.deepEqual(roundFindings([comment, { ...comment, id: 2, body: 'Resolved, thanks.', isReply: true }]), [
      {
        id: 1,
        url: 'u1',
        path: 'src/a.rs',
        startLine: 3,
        line: 5,
        severity: 'major',
        category: 'Security',
        effort: 'Quick win',
        title: 'Validate the input',
      },
    ])
  })

  test('appends a new round, replaces a round pin, and refuses another tier', () => {
    const entry = { tier: 'cr-round-small', repo: 'o/r', pr: 1, base: 'b2', head: 'h2' }
    const older = { ...entry, tier: 'cr-round-tiny', base: 'b1', head: 'h1' }
    const other = { tier: 'skill', repo: 'o/x', pr: 9, base: 'b', head: 'h' }
    const corpus = [other, older]

    assert.deepEqual(pinCorpusEntry([other], entry), [other, entry])
    assert.deepEqual(pinCorpusEntry(corpus, entry), [other, entry])
    assert.deepEqual(corpus, [other, older])
    assert.throws(() => pinCorpusEntry([{ ...entry, tier: 'skill-clean' }], entry), /already pinned under tier skill-clean$/u)
  })

  test('plans missing tags for creation, keeps matching tags, and refuses a moved tag', () => {
    const wanted = [
      ['refs/tags/dakar-eval/pr-1-base', 'b'],
      ['refs/tags/dakar-eval/pr-1-head', 'h'],
    ]

    assert.deepEqual(planTags(wanted, new Map([['refs/tags/dakar-eval/pr-1-base', 'b']])), [
      { name: 'refs/tags/dakar-eval/pr-1-base', oid: 'b', action: 'exists' },
      { name: 'refs/tags/dakar-eval/pr-1-head', oid: 'h', action: 'create' },
    ])
    assert.throws(
      () => planTags(wanted, new Map([['refs/tags/dakar-eval/pr-1-head', 'x']])),
      /^Error: refs\/tags\/dakar-eval\/pr-1-head already points at x, not h$/u,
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
        resolution: JSON.parse('null'),
      },
      {
        name: 'Observability',
        status: 'warning',
        explanation: 'Logs are thin.',
        explanationSource: 'table',
        resolution: JSON.parse('null'),
      },
      {
        name: 'Unit Architecture',
        status: 'inconclusive',
        explanation: 'Could not decide.',
        explanationSource: 'table',
        resolution: JSON.parse('null'),
      },
    ])
  })

  test('reads full details whose summary has no strong element', () => {
    const plain = details.replace('<summary><strong>Full details: Testing (Overall)</strong></summary>', '<summary>Full details: Testing (Overall)</summary>')
    const [check] = parsePremergeChecks(tableRevision([['Testing (Overall)', 'Error', 'The change adds…']], plain))

    assert.equal(check.explanationSource, 'details')
    assert.equal(check.resolution, 'Add a test.')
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

  test('falls back to the older prose format', () => {
    const body = '_⚠️ Potential issue_ | _🟠 Major_\n\n**Guard the empty list**\n\nDetails.'

    assert.deepEqual(parseFindingHeader(body), {
      severity: 'major',
      category: JSON.parse('null'),
      effort: JSON.parse('null'),
      title: 'Guard the empty list',
    })
  })
})

describe('diff classification', () => {
  test.each([
    ['src/lib.rs', 'rust'],
    ['pkg/module.py', 'python'],
    ['web/app.tsx', 'typescript'],
    ['scripts/tool.mjs', 'javascript'],
    ['docs/guide.md', 'docs'],
    ['.github/workflows/ci.yml', 'config'],
    ['Makefile', 'other'],
    ['.gitignore', 'other'],
  ])('%s is %s', (path, kind) => {
    assert.equal(fileKind(path), kind)
  })

  test('counts kinds in alphabetical key order', () => {
    assert.deepEqual(Object.entries(countFileKinds(['b.rs', 'a.md', 'c.rs', 'Makefile'])), [
      ['docs', 1],
      ['other', 1],
      ['rust', 2],
    ])
  })

  test('names the most-changed code kind and breaks ties in a fixed order', () => {
    assert.equal(toolchainOf({ docs: 9, python: 2, rust: 1 }), 'python')
    assert.equal(toolchainOf({ python: 2, rust: 2 }), 'rust')
    assert.equal(toolchainOf({ javascript: 3, typescript: 3 }), 'typescript')
    assert.equal(toolchainOf({ config: 2, docs: 1 }), 'docs')
    assert.equal(toolchainOf({ config: 2, other: 1 }), 'config')
  })

  test.each([
    [1, 'tiny'],
    [2, 'small'],
    [5, 'small'],
    [6, 'medium'],
    [20, 'medium'],
    [21, 'large'],
  ])('%i changed files is %s', (files, tier) => {
    assert.equal(sizeTier(files), tier)
  })
})

describe('tag triggers', () => {
  const tag = 'dakar-eval/pr-12-head'

  test.each([
    [['v*.*.*'], false],
    [['*'], false],
    [['**'], true],
    [['dakar-eval/*'], true],
    [['**', '!dakar-eval/**'], false],
    [['**[0-9]+.[0-9]+.[0-9]+*'], false],
    ['dakar-eval/pr-[0-9]+-head', true],
  ])('filter %j selects the tag: %s', (patterns, selected) => {
    assert.equal(filterSelects(patterns, tag), selected)
  })

  test('a literal pattern selects exactly its own name', () => {
    const name = fc.stringMatching(/^[a-z][a-z0-9-]{0,12}$/u)
    fc.assert(fc.property(name, name, (pattern, ref) => filterSelects([pattern], ref) === (pattern === ref)))
  })

  test.each([
    ['on: create', ['create runs on every tag creation']],
    ['on: [push]', ['push has no branch or tag filter, so every tag triggers it']],
    ['on:\n  push:\n    branches: [main]', []],
    ['on:\n  push:\n    tags: ["v*"]', []],
    ['on:\n  push:\n    tags: ["**"]', [`push tags filter selects ${tag}`]],
    ['on:\n  push:\n    tags-ignore: ["v*"]', [`push tags-ignore does not exclude ${tag}`]],
    ['on:\n  pull_request:\n  workflow_dispatch:', []],
  ])('%s', (yaml, reasons) => {
    assert.deepEqual(tagTriggerReasons(loadYaml(yaml), tag), reasons)
  })
})

describe('records', () => {
  const position = {
    roundStartedAt: '2026-12-01T10:01:00Z',
    nextRoundStartedAt: JSON.parse('null'),
    supersededAt: JSON.parse('null'),
    recordedBase: BASE,
    revision: { editedAt: '2026-12-01T10:06:00Z', body: tableRevision([['Title check', 'Passed', 'Fine.']]) },
  }
  const record = buildRoundRecord({
    pullRequest: { repo: 'leynos/example', pr: 12, url: 'https://github.com/leynos/example/pull/12', title: 'Add a thing' },
    review: { id: 1, url: 'u', state: 'COMMENTED', submittedAt: '2026-12-01T10:00:00Z', commit: HEAD },
    findings: [],
    summaryComment: { id: 2, url: 's' },
    position,
    diff: { base: BASE, paths: ['src/a.rs', 'src/b.rs'], shortstat: '2 files changed' },
  })

  test('describes the round, tags, and checks, with adjudication pending', () => {
    assert.equal(record.round.sizeTier, 'small')
    assert.equal(record.round.toolchain, 'rust')
    assert.deepEqual(record.round.tags, {
      base: 'refs/tags/dakar-eval/pr-12-base',
      head: 'refs/tags/dakar-eval/pr-12-head',
    })
    assert.equal(record.coderabbit.summaryComment.revisionEditedAt, '2026-12-01T10:06:00Z')
    assert.equal(record.coderabbit.premergeChecks[0].name, 'Title check')
    assert.equal(record.adjudication, JSON.parse('null'))
  })

  test('derives the corpus entry the live harness reads', () => {
    assert.deepEqual(corpusEntryFor(record), {
      tier: 'cr-round-small',
      repo: 'leynos/example',
      pr: 12,
      base: BASE,
      head: HEAD,
    })
  })

  test('parses round references', () => {
    assert.deepEqual(parseRoundReference('leynos/ortho-config#673'), {
      repo: 'leynos/ortho-config',
      owner: 'leynos',
      name: 'ortho-config',
      pr: 673,
    })
    assert.throws(() => parseRoundReference('ortho-config#673'), /owner\/repo#number/u)
  })

  test('rewrites only the text between the table markers', () => {
    const readme = 'Intro.\n\n<!-- rounds-table:start -->\nold\n<!-- rounds-table:end -->\n\nOutro.\n'
    const updated = withRoundsTable(readme, [record])

    assert.ok(updated.startsWith('Intro.\n\n<!-- rounds-table:start -->\n\n| Round'))
    assert.ok(updated.includes('`leynos/example#12` | small | rust      | 2     | 0        | 1 (none)'))
    assert.ok(updated.endsWith('<!-- rounds-table:end -->\n\nOutro.\n'))
    assert.throws(() => withRoundsTable('no markers', [record]), /rounds-table:start/u)
  })
})

describe('describeDiff', () => {
  /** Run Git in the fixture repository. */
  const git = (repo, args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim()

  /** Commit one file change and return the commit. */
  function commit(repo, path, text) {
    writeFileSync(join(repo, path), text)
    git(repo, ['add', path])
    git(repo, ['commit', '--quiet', '-m', `change ${path}`])
    return git(repo, ['rev-parse', 'HEAD'])
  }

  test('reviews from the merge base when the recorded base is the moved target tip', () => {
    const repo = mkdtempSync(join(tmpdir(), 'dakar-rounds-'))
    onTestFinished(() => rmSync(repo, { recursive: true, force: true }))
    git(repo, ['init', '--quiet', '-b', 'main'])
    git(repo, ['config', 'user.name', 'Dakar test'])
    git(repo, ['config', 'user.email', 'dakar@example.invalid'])
    const forkPoint = commit(repo, 'README.md', 'one\n')
    git(repo, ['switch', '--quiet', '-c', 'feature'])
    commit(repo, 'lib.rs', 'fn main() {}\n')
    const head = commit(repo, 'notes.md', 'notes\n')
    git(repo, ['switch', '--quiet', 'main'])
    const movedTip = commit(repo, 'README.md', 'two\n')

    const diff = describeDiff(repo, movedTip, head)

    assert.equal(diff.base, forkPoint)
    assert.deepEqual(diff.paths, ['lib.rs', 'notes.md'])
    assert.match(diff.shortstat, /2 files changed/u)
    const absent = 'f'.repeat(40)
    assert.deepEqual(laterThan(repo, head, [forkPoint, movedTip, absent]), [movedTip, absent])
  })
})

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

  test('every record has a pre-merge table and only findings anchored to its review', () => {
    for (const { file, record } of records) {
      assert.ok(record.coderabbit.premergeChecks.length > 0, file)
      assert.equal(record.coderabbit.review.commit, record.round.head, file)
      assert.equal(record.round.changedFiles, Object.values(record.round.fileKinds).reduce((a, b) => a + b, 0), file)
    }
  })

  test('the README table matches the records', () => {
    const readme = readFileSync(join(RECORDS_DIR, 'README.md'), 'utf8')

    assert.ok(readme.includes(renderRoundsTable(records.map(({ record }) => record))))
  })
})

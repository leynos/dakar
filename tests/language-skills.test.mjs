/**
 * Check trust boundaries on the host's optional skill catalogue.
 *
 * @module
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { onTestFinished, test } from 'bun:test'
import { languageSkillsDirectory, loadLanguageSkills } from '../scripts/language-skills.mjs'

test('routers cannot be supplied by the checkout', () => {
  const root = mkdtempSync(join(tmpdir(), 'dakar-skills-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const repo = join(root, 'repo')
  mkdirSync(repo)
  assert.equal(loadLanguageSkills(undefined, repo), undefined)
  assert.throws(() => loadLanguageSkills('./skills', repo), /absolute/u)
  for (const name of ['rust', 'python', 'typescript']) {
    const directory = join(root, name + '-router')
    mkdirSync(directory)
    writeFileSync(join(directory, 'SKILL.md'), name)
  }
  assert.ok(loadLanguageSkills(root, repo).python.endsWith('\npython'))
  const file = join(root, 'rust-router', 'SKILL.md')
  writeFileSync(file, 'a'.repeat(16_385))
  assert.throws(() => loadLanguageSkills(root, repo), /oversized/u)
  rmSync(file)
  writeFileSync(join(repo, 'untrusted.md'), 'bad')
  symlinkSync(join(repo, 'untrusted.md'), file)
  assert.throws(() => loadLanguageSkills(root, repo), /outside the reviewed checkout/u)
})

test('discover the installed catalogue by default and honour explicit overrides', () => {
  const data = mkdtempSync(join(tmpdir(), 'dakar-data-'))
  onTestFinished(() => rmSync(data, { recursive: true, force: true }))
  const env = { XDG_DATA_HOME: data }
  const root = join(data, 'dakar', 'language-skills')
  assert.equal(languageSkillsDirectory(env), undefined)
  mkdirSync(root, { recursive: true })
  assert.equal(languageSkillsDirectory(env), root)
  assert.throws(() => loadLanguageSkills(languageSkillsDirectory(env), data), /ENOENT/u)
  assert.equal(languageSkillsDirectory({ ...env, DAKAR_LANGUAGE_SKILLS_DIR: '' }), '')
  assert.equal(languageSkillsDirectory({ ...env, DAKAR_LANGUAGE_SKILLS_DIR: data }), data)
})

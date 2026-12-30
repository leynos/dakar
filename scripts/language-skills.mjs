/**
 * Load operator-selected language routers outside the reviewed repository.
 *
 * @module
 */
import { readFileSync, realpathSync } from 'node:fs'
import nodePath from 'node:path'
import { isRepositoryRelativePath } from './repository-paths.mjs'

/**
 * Read the three pinned router entry points from a trusted skills installation.
 *
 * @param {string | undefined} root - Absolute operator-supplied skills directory.
 * @param {string} repoRoot - Reviewed checkout, which must not supply a router.
 * @returns {Record<string, string> | undefined} Prompt blocks, omitted when disabled.
 */
export function loadLanguageSkills(root, repoRoot) {
  if (!root) return
  if (!nodePath.isAbsolute(root)) throw new Error('DAKAR_LANGUAGE_SKILLS_DIR must be absolute')
  const checkout = realpathSync(repoRoot)
  const directory = realpathSync(root)
  return Object.fromEntries(['rust', 'python', 'typescript'].map((language) => {
    const name = `${language}-router`
    const file = realpathSync(nodePath.join(directory, name, 'SKILL.md'))
    if (isRepositoryRelativePath(nodePath.relative(checkout, file)) || !isRepositoryRelativePath(nodePath.relative(directory, file))) {
      throw new Error(`Expected ${name} inside the trusted skills directory and outside the reviewed checkout`)
    }
    const content = readFileSync(file, 'utf8')
    if (!content.trim() || content.length > 16_384) throw new Error(`Invalid or oversized router: ${name}`)
    return [language, `Language skill from ${file}\n${content}`]
  }))
}

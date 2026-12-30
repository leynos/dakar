/**
 * Own private review journals and validate persisted responses before reuse.
 *
 * @module
 */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { fromJSONSchema } from 'zod'

/** Fingerprint the deterministic host representation without storing its text. */
export function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

/** Use the exact workflow schema plus assignment and verdict invariants. */
export function validateReply(plan, task, value, candidates) {
  const schema = task ? plan.candidateSchema : plan.auditSchema
  const parsed = fromJSONSchema(schema).safeParse(value)
  if (!parsed.success) throw new Error('Invalid response schema')
  if (task) {
    if (value.taskId !== task.taskId || value.metrics.filesInspected !== task.files.length ||
        value.metrics.findingsProposed !== value.candidates.length ||
        value.candidates.some((item) => !task.files.includes(item.path))) throw new Error('Invalid finder coverage')
  } else {
    const remaining = new Map(candidates.map((item) => [item.candidateId, item]))
    const ranks = ['critical', 'high', 'medium', 'low']
    for (const verdict of value.verdicts) {
      const item = remaining.get(verdict.candidateId)
      if (!item || !verdict.reason.trim() || !verdict.evidenceChecked.trim() ||
          (verdict.status === 'severity_downgraded' && ranks.indexOf(verdict.acceptedSeverity) <= ranks.indexOf(item.severity))) {
        throw new Error('Invalid audit verdict')
      }
      remaining.delete(verdict.candidateId)
    }
    if (remaining.size > 0) throw new Error('Incomplete audit')
  }
  const text = JSON.stringify(value)
  if (/\b(?:Bearer\s+\S+|sk-[\w-]{12,})/iu.test(text)) throw new Error('Sensitive output')
  for (const [key, secret] of Object.entries(process.env)) {
    if (/KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH/iu.test(key) && secret.length >= 6 && text.includes(secret)) {
      throw new Error('Sensitive output')
    }
  }
}

/** Exclude operational controls while binding the complete plan and trusted evidence. */
export function reviewIdentity(args, plan, components) {
  const semantic = { ...args }
  for (const key of ['budgetGbp', 'flexAttempts', 'perCallTimeoutSeconds', 'flexInitialBackoffSeconds', 'flexMaxBackoffSeconds', 'flexJitterSeconds']) {
    delete semantic[key]
  }
  return digest([1, semantic, plan.tasks, plan.auditSchema, plan.candidateSchema, components])
}

/** Refuse overlapping writers and retain an explicit lock after an unclean exit.
 * @returns {object} Private state, atomic save operation and lock release.
 */
export function openJournal(options, identity, plan) {
  const name = options.resume || options.checkpoint
  if (!/^[\w-]{1,80}$/u.test(name) || (options.resume && options.checkpoint)) throw new Error('Choose one checkpoint name using letters, digits, underscores or hyphens')
  const home = options.stateRoot || process.env.XDG_STATE_HOME || path.join(homedir(), '.local/state')
  const directory = path.resolve(home, 'dakar', 'checkpoints')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  if (realpathSync(directory) !== directory) throw new Error('Checkpoint directory must be a real directory')
  if (options.repoRoot && (directory + path.sep).startsWith(realpathSync(options.repoRoot) + path.sep)) throw new Error("Keep checkpoints outside the reviewed repository")
  const file = path.join(directory, name + '.json')
  const lock = file + '.lock'
  writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 })
  const close = () => unlinkSync(lock)
  try {
    const state = options.resume ? restore(file, identity, plan) : initialise(file, identity, plan)
    if (plan.budgetUsd > state.budgetUsd && options.budgetGbp === undefined) throw new Error('Explicit --budget-gbp required to raise checkpoint budget')
    if (state.entries.reduce((sum, item) => sum + item.usd, 0) > plan.budgetUsd + 1e-12) throw new Error("Budget below committed estimates")
    state.budgetUsd = plan.budgetUsd
    const save = () => {
      const temporary = file + '.' + randomUUID()
      writeFileSync(temporary, JSON.stringify({ state, checksum: digest(state) }), { mode: 0o600, flag: 'wx', flush: true })
      renameSync(temporary, file)
    }
    save()
    return { state, save, close }
  } catch (error) {
    close()
    throw error
  }
}

function initialise(file, identity, plan) {
  if (existsSync(file)) throw new Error('Checkpoint already exists. Use --resume or a fresh name')
  const slots = plan.tasks.map(({ task }) => ({ id: task.taskId, files: task.files, status: 'pending' }))
  slots.push({ id: 'audit', files: [], status: 'pending' })
  return { identity, budgetUsd: plan.budgetUsd, slots, entries: [] }
}

function restore(file, identity, plan) {
  if (realpathSync(file) !== file) throw new Error('Invalid checkpoint path')
  const { state, checksum } = JSON.parse(readFileSync(file, 'utf8'))
  if (digest(state) !== checksum) throw new Error('Corrupt checkpoint')
  if (state.identity !== identity) throw new Error('Review identity changed. Check range, policy, context, adapters and plan. Start a fresh checkpoint')
  const expected = [...plan.tasks.map(({ task }) => task.taskId), 'audit']
  if (digest(state.slots.map((slot) => slot.id)) !== digest(expected) ||
      !state.entries.every((entry) => expected.includes(entry.id) && Number.isFinite(entry.usd) && entry.usd >= 0)) throw new Error('Invalid checkpoint ledger')
  for (const [index, slot] of state.slots.entries()) {
    if (slot.status === 'in-flight') slot.status = 'unknown'
    if (slot.status === 'successful' && slot.id !== 'audit') validateReply(plan, plan.tasks[index].task, slot.value)
  }
  return state
}

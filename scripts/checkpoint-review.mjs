/**
 * Coordinate resumable adapter calls while ODW owns planning and reconciliation.
 *
 * @module
 */
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { digest, openJournal, reviewIdentity, validateReply } from './checkpoint-store.mjs'

const execute = promisify(execFile)
const maximum = 64 * 1024 * 1024

function attempt(command, prompt, options) {
  const run = execute(command[0], command.slice(1), { ...options, maxBuffer: maximum, killSignal: 'SIGKILL' })
  run.child.stdin.on('error', () => {})
  run.child.stdin.end(prompt)
  return run
}

function candidatesIn(prompt) {
  const start = prompt.indexOf('Candidate findings JSON:\n')
  const end = prompt.indexOf('\n\nChanged files:', start)
  if (start === -1 || end === -1) throw new Error('Missing audit inputs')
  return JSON.parse(prompt.slice(start + 'Candidate findings JSON:\n'.length, end))
}

function cost(state) {
  return state.entries.reduce((sum, entry) => sum + entry.usd, 0)
}

function reserve(journal, slot, usd, reserveUsd) {
  const { state, save } = journal
  const admitted = cost(state) + usd + reserveUsd <= state.budgetUsd + 1e-12
  slot.status = admitted ? 'in-flight' : 'refused'
  const entry = { id: slot.id, usd: admitted ? usd : 0, status: admitted ? 'unknown' : 'refused' }
  state.entries.push(entry)
  save()
  return admitted ? entry : undefined
}

/** Invoke only missing work, charging each attempt before contacting the provider. */
export async function dispatchCheckpoint(context, request) {
  const { plan, journal, invoke, signal } = context
  const { state, save } = journal
  const { adapter, prompt } = request
  const audit = adapter === plan.lanes.terra.adapter
  const pack = audit ? undefined : plan.tasks.find((item) => item.task.adapter === adapter && prompt.includes(item.prompt))
  if (!audit && !pack) throw new Error('Unexpected adapter input')
  const slot = state.slots.find((item) => item.id === (audit ? 'audit' : pack.task.taskId))
  if (audit && state.slots.some((item) => item !== slot && item.status !== 'successful')) throw new Error('Missing finder')
  const candidates = audit ? candidatesIn(prompt) : undefined
  const fingerprint = digest([adapter, prompt])
  if (slot.input && slot.input !== fingerprint) throw new Error('Adapter input changed')
  slot.input = fingerprint
  if (slot.status === 'successful') {
    validateReply(plan, pack?.task, slot.value, candidates)
    context.reused.add(slot.id)
    return slot.value
  }
  if (slot.status === 'permanent' || context.started.has(slot.id)) return
  context.started.add(slot.id)
  const retry = plan.flexRetry
  for (let index = 0; index < retry.flexAttempts; index++) {
    if (index > 0) await delay(1000 * Math.min(retry.flexMaxBackoffSeconds, retry.flexInitialBackoffSeconds * 2 ** (index - 1)), undefined, { signal })
    signal.throwIfAborted()
    const entry = reserve(journal, slot, audit ? plan.reservedAuditUsd : pack.usd, audit ? 0 : plan.reservedAuditUsd)
    if (!entry) return
    const start = performance.now()
    try {
      const raw = await invoke(adapter, prompt, entry)
      const result = JSON.parse(raw)
      validateReply(plan, pack?.task, result, candidates)
      slot.value = result
      slot.status = 'successful'
    } catch (error) {
      const transient = error.killed || /timed? ?out|429|rate limit|temporarily unavailable|resource_unavailable|ECONNRESET|\b50[0234]\b/iu.test(error.stderr || error.message)
      slot.status = signal.aborted ? 'unknown' : (transient ? 'transient' : 'permanent')
    }
    entry.elapsedMs = Math.round(performance.now() - start)
    entry.status = slot.status
    save()
    if (slot.status !== 'transient') return slot.value
  }
}

function service(context, socket) {
  let text = ''
  socket.setEncoding('utf8')
  socket.on('error', () => socket.destroy())
  socket.on('data', (chunk) => {
    text += chunk
    if (text.length > maximum) socket.destroy()
  })
  socket.on('end', async () => {
    try {
      const value = await dispatchCheckpoint(context, JSON.parse(text))
      socket.end(value ? JSON.stringify(value) : '')
    } catch {
      context.invalid = true
      socket.end()
    }
  })
}

function configureBridge(plan, options, packageRoot, address) {
  const config = JSON.parse(readFileSync(options.odwConfigPath, 'utf8'))
  const retry = plan.flexRetry
  const timeout = retry.flexAttempts * (retry.perCallTimeoutSeconds + retry.flexMaxBackoffSeconds) + 15
  for (const adapter of new Set([...plan.tasks.map(({ task }) => task.adapter), plan.lanes.terra.adapter])) {
    config.adapters[adapter] = {
      command: [process.execPath, path.join(packageRoot, 'scripts/checkpoint-bridge.mjs'), address, adapter],
      stdin: '{prompt}', timeout,
    }
  }
  writeFileSync(options.odwConfigPath, JSON.stringify(config))
}

function checkpointSummary(context) {
  const { state } = context.journal
  return {
    identity: state.identity,
    budgetUsd: state.budgetUsd,
    committedUsd: cost(state),
    entries: state.entries,
    reused: [...context.reused],
    slots: state.slots.map(({ id, files, status, input }) => ({ id, files, status, input })),
  }
}

async function serve(context, launch) {
  const directory = mkdtempSync(path.join(tmpdir().length > 76 ? '/tmp' : tmpdir(), 'dakar-broker-'))
  const address = path.join(directory, 'ipc')
  const server = createServer({ allowHalfOpen: true }, (socket) => service(context, socket))
  const cancel = () => context.controller.abort()
  process.once('SIGINT', cancel)
  process.once('SIGTERM', cancel)
  try {
    server.listen(address)
    await once(server, 'listening')
    return await launch(address)
  } finally {
    cancel()
    process.off('SIGINT', cancel)
    process.off('SIGTERM', cancel)
    await new Promise((resolve) => server.close(resolve))
    rmdirSync(directory)
  }
}

/** Keep the checkpoint writer in the host process, outside agent workspaces. */
export async function runCheckpoint({ options, args, plan, packageRoot, env, runArgs, extract }) {
  const read = (file) => readFileSync(path.join(packageRoot, file), 'utf8')
  const components = ['workflows/dakar-review.js', 'odw.config.json', 'adapters/pi/models.json', 'adapters/pi/extensions/flex-tier.ts'].map((file) => read(file))
  const adapters = JSON.parse(read('odw.config.json')).adapters
  const identity = reviewIdentity(args, plan, components)
  const controller = new AbortController()
  const { signal } = controller
  const journal = openJournal({ ...options, repoRoot: args.repoRoot }, identity, plan)
  const invoke = async (adapter, prompt, entry) => {
    const cwd = mkdtempSync(path.join(tmpdir(), 'dakar-call-'))
    const usage = path.join(cwd, 'usage.jsonl')
    try {
      const result = await attempt(adapters[adapter].command, prompt, {
        cwd, signal, timeout: plan.flexRetry.perCallTimeoutSeconds * 1000, env: { ...env, DAKAR_USAGE_LOG: usage },
      })
      return result.stdout
    } finally {
      collectUsage(usage, env.DAKAR_USAGE_LOG, entry)
    }
  }
  const context = { plan, journal, invoke, controller, signal, started: new Set(), reused: new Set() }
  try {
    let output
    try {
      output = await serve(context, async (address) => {
        configureBridge(plan, options, packageRoot, address)
        const result = await execute(options.odwBin || 'odw', runArgs, {
          env, signal, maxBuffer: maximum, timeout: (options.timeout || 3600) * 1000,
        })
        return extract(result.stdout)
      })
    } catch {
      output = { ok: false, stage: 'checkpoint', error: 'Interrupted review or failed workflow. Check the journal before resuming.' }
    }
    const checkpoint = checkpointSummary(context)
    const missing = checkpoint.slots.some((slot) => slot.status !== 'successful' && (slot.id !== 'audit' || output.metrics?.auditCandidateCount !== 0))
    if (context.invalid || (output.ok && missing)) {
      return { ok: false, stage: 'checkpoint', error: 'Invalid checkpoint coverage or changed adapter input', checkpoint }
    }
    return { ...output, checkpoint }
  } finally {
    journal.close()
  }
}

function collectUsage(file, destination, entry) {
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return
  }
  writeFileSync(destination, text, { flag: 'a', mode: 0o600 })
  entry.tokens = 0
  for (const line of text.trim().split('\n')) {
    const tokens = JSON.parse(line).usage?.totalTokens
    if (Number.isSafeInteger(tokens)) entry.tokens += tokens
  }
}

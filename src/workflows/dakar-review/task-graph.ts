/**
 * Classify changed files and construct the bounded review task graph.
 *
 * @module
 */
import type { LunaFlexLaneRole } from './model-routing.ts'
import type { ModelSpec, PreparedReview, ReviewTask } from './types.ts'
import { adapterForReasoning, baseModel, flexLaneRole, modelForRole, modelName } from './model-routing.ts'

/** Defines the bounded limits and model set used to construct review tasks. */
export interface TaskGraphConfig {
  /** Workflow-wide findings cap; each task further tightens this per its kind. */
  maxFindings: number
  /** Total task budget, including the mandatory review-summary task. */
  maxTasks: number
  /** Ordered model assignments used to route tasks by role. */
  reviewModels: readonly Readonly<ModelSpec>[]
}

/** Bounds and lane selection for the deterministic Flex finder plan. */
export interface FlexFinderConfig {
  /** Upper bound on the number of Luna Flex finder calls the plan may dispatch. */
  maxLunaFlexCalls: number
  /** Planned-task cap that composes with the Luna call cap to bound dispatched packs. */
  maxTasks: number
  /** Maximum number of changed files packed into each homogeneous finder pack. */
  transactionMaxFiles: number
  /** Luna finder lane, either the default or a pre-registered de-escalation lane. */
  lunaRole: LunaFlexLaneRole
  /** Per-pack findings cap, further tightened by kind when tasks are built. */
  maxFindings: number
}

/** Carries the bounded finder packs and explicit files outside the plan. */
export interface FlexFinderPlan {
  /** Shards needed for all changed files before either limit applies. */
  requiredShards: number
  /** Effective upper bound after combining both caller limits. */
  shardCap: number
  /** Bounded, deterministic finder packs ready for dispatch. */
  packs: ReviewTask[]
  /** Changed files left outside the coverage window and thus not packed. */
  truncatedFiles: string[]
}

/** Fixed kind order that keeps Flex finder packs deterministic and homogeneous. */
const FLEX_PACK_KIND_ORDER = ['source', 'tests', 'config', 'docs'] as const

/**
 * Maps a changed path onto the coarse Flex pack kind used for homogeneous packing.
 *
 * Dependency and unknown kinds fold into `source`, matching the legacy task
 * grouping, so every changed file belongs to exactly one packing bucket.
 *
 * @param path - Changed repository-relative path.
 * @returns One of `source`, `tests`, `config`, or `docs`.
 */
function flexPackKind(path: string): (typeof FLEX_PACK_KIND_ORDER)[number] {
  const kind = classifyPath(path)
  if (kind === 'tests' || kind === 'config' || kind === 'docs') return kind
  return 'source'
}

/**
 * Classifies a repository-relative path into a review task kind.
 *
 * @param path - Changed repository-relative path to classify.
 * @returns A tests, docs, dependency, config, source, or unknown kind.
 */
export function classifyPath(path: string): string {
  if (/\b(test|tests|spec|__tests__)\b/u.test(path) || /\.(test|spec)\.[cm]?[jt]sx?$/u.test(path)) return 'tests'
  if (/\.(md|mdx|rst|adoc)$/u.test(path) || path.startsWith('docs/')) return 'docs'
  if (/(^|\/)(package(-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|go\.sum)$/u.test(path)) return 'dependency'
  if (/\.(ya?ml|toml|json|ini|conf)$/u.test(path) || path.startsWith('.github/')) return 'config'
  if (/\.(c|cc|cpp|cs|go|java|js|jsx|mjs|py|rb|rs|ts|tsx)$/u.test(path)) return 'source'
  return 'unknown'
}

/**
 * Splits values into ordered chunks without dropping or duplicating entries.
 *
 * @param values - Values to partition while preserving their order.
 * @param size - Positive integer maximum number of values in each chunk.
 * @returns Ordered chunks whose flattened contents equal the input.
 * @throws {RangeError} When size is not a positive integer.
 */
export function chunk<T>(values: T[], size: number): T[][] {
  if (!Number.isInteger(size) || size <= 0) throw new RangeError('chunk size must be a positive integer')
  const chunks = []
  for (let index = 0; index < values.length; index += size) chunks.push(values.slice(index, index + size))
  return chunks
}

/**
 * Builds one routed review-task specification for a file group.
 *
 * @param kind - Review kind used to select role, limits, and verification policy.
 * @param files - Changed files assigned exclusively to this task.
 * @param index - Zero-based task index within the kind.
 * @param config - Valid task limits and ordered model assignments.
 * @returns A complete task specification ready for ODW dispatch.
 * @throws {TypeError} When the selected model has no valid identifier.
 */
export function taskSpec(kind: string, files: string[], index: number, config: TaskGraphConfig): ReviewTask {
  const role = roleForTaskKind(kind)
  const assigned = modelForRole(role, config.reviewModels)
  return {
    taskId: `${kind}-${index + 1}`, kind, files, assignedModel: modelName(assigned),
    adapter: adapterForReasoning(assigned.reasoning), model: baseModel(assigned.model),
    modelLabel: assigned.label, role,
    maxFindings: Math.max(1, Math.min(config.maxFindings, kind === 'source' ? 6 : 3)),
    verificationPolicy: role === 'high' ? 'verify-all' : 'verify-non-low-and-sampled-low',
  }
}

/** Maps the task kind to its configured model role. */
function roleForTaskKind(kind: string): string {
  if (kind === 'source') return 'high'
  if (kind === 'tests') return 'medium'
  if (kind === 'docs' || kind === 'config') return 'mini'
  return 'spark'
}

/**
 * Distributes a finite task budget across populated file groups by load.
 *
 * @param groups - Distinct task kinds with at least one changed file each.
 * @param budget - Maximum slots available across all groups.
 * @returns A map assigning at least one slot per supplied group when budget permits.
 */
export function distributeTaskSlots(groups: Array<{ kind: string; files: string[] }>, budget: number): Map<string, number> {
  const slots = new Map(groups.map((group) => [group.kind, 1]))
  let remaining = budget - groups.length
  while (remaining > 0) {
    let target: string | undefined
    let worstLoad = -1
    for (const group of groups) {
      const allocated = slots.get(group.kind) ?? 1
      if (allocated >= group.files.length) continue
      const load = group.files.length / allocated
      if (load > worstLoad) { worstLoad = load; target = group.kind }
    }
    if (target === undefined) break
    slots.set(target, (slots.get(target) ?? 1) + 1)
    remaining -= 1
  }
  return slots
}

/** Groups changed files by their review task kind. */
function groupReviewFiles(changedFiles: string[]): Map<string, string[]> {
  const groups = new Map<string, string[]>()
  for (const file of changedFiles) {
    const kind = classifyPath(file)
    const key = kind === 'dependency' || kind === 'unknown' ? 'source' : kind
    const files = groups.get(key) ?? []
    files.push(file)
    groups.set(key, files)
  }
  return groups
}

/** Selects nonempty file groups in the stable task ordering. */
function populatedFileGroups(groups: Map<string, string[]>): Array<{ kind: string; files: string[] }> {
  const populated: Array<{ kind: string; files: string[] }> = []
  for (const kind of ['source', 'tests', 'config', 'docs']) {
    const files = groups.get(kind) || []
    if (files.length > 0) populated.push({ kind, files })
  }
  return populated
}

/**
 * Constructs complete changed-file coverage plus the mandatory summary task.
 *
 * @param prepared - Trusted prepare result containing the reviewed changed files.
 * @param config - Positive task and finding limits with routed model assignments.
 * @returns A bounded task graph covering every changed file.
 * @throws {Error} When the task budget cannot cover every group and the summary.
 */
export function buildTaskGraph(prepared: PreparedReview, config: TaskGraphConfig): ReviewTask[] {
  const groups = groupReviewFiles(prepared.changedFiles || [])
  const populated = populatedFileGroups(groups)
  const budget = Math.max(1, config.maxTasks) - 1
  if (populated.length > budget) {
    throw new Error(`maxTasks=${config.maxTasks} is too small: ${populated.length} changed-file groups plus a review summary cannot fit; raise maxTasks or narrow the review range`)
  }
  const slots = distributeTaskSlots(populated, budget)
  const tasks: ReviewTask[] = []
  for (const group of populated) {
    const size = Math.max(1, Math.ceil(group.files.length / (slots.get(group.kind) ?? 1)))
    for (const [index, part] of chunk(group.files, size).entries()) tasks.push(taskSpec(group.kind, part, index, config))
  }
  tasks.push(taskSpec('review-summary', prepared.changedFiles || [], 0, config))
  return tasks
}

/**
 * Builds the deterministic Luna Flex finder plan for the default route.
 *
 * Changed files are grouped by their coarse kind in a fixed order, chunked into
 * homogeneous packs of at most `transactionMaxFiles`, and capped at the
 * effective pack cap, `min(maxTasks, maxLunaFlexCalls)`. The legacy
 * cross-cutting review-summary task is dropped on this route because the Terra
 * issue-set audit subsumes it. Files beyond the `cap x transactionMaxFiles`
 * coverage window are not packed and are returned as `truncatedFiles` so the
 * host can reject an incomplete plan before dispatch.
 *
 * @param prepared - Trusted prepare result containing the reviewed changed files.
 * @param config - Luna call cap, per-pack file cap, lane, and finding limit.
 * @returns The bounded finder packs and any changed files left uncovered.
 */
export function buildFlexFinderPlan(
  prepared: PreparedReview,
  config: FlexFinderConfig,
): FlexFinderPlan {
  const lane = flexLaneRole(config.lunaRole)
  const perPack = Math.max(1, config.transactionMaxFiles)
  const buckets = new Map<string, string[]>()
  for (const file of prepared.changedFiles || []) {
    const kind = flexPackKind(file)
    const files = buckets.get(kind) ?? []
    files.push(file)
    buckets.set(kind, files)
  }
  const orderedChunks: Array<{ kind: string; files: string[] }> = []
  for (const kind of FLEX_PACK_KIND_ORDER) {
    for (const files of chunk(buckets.get(kind) || [], perPack)) orderedChunks.push({ kind, files })
  }
  // --max-tasks is the planned-task cap and composes with --max-luna-calls: the
  // effective finder cap is the smaller of the two, so a low maxTasks bounds the
  // dispatched packs even when maxLunaFlexCalls is higher. Truncation accounting
  // reflects this effective cap.
  const effectiveCap = Math.max(1, Math.min(config.maxTasks, config.maxLunaFlexCalls))
  const admittedChunks = orderedChunks.slice(0, effectiveCap)
  const truncatedFiles = orderedChunks.slice(effectiveCap).flatMap((entry) => entry.files)
  const packs = admittedChunks.map(
    /**
     * Project one admitted finder chunk into a dispatchable Luna task.
     *
     * @param entry - chunk kind and the files it covers.
     * @param index - position within the admitted order.
     * @returns the task carrying the lane routing and the per-kind finding cap.
     */
    (entry, index): ReviewTask => ({
      taskId: `luna-flex-${index + 1}`,
      kind: entry.kind,
      files: entry.files,
      assignedModel: modelName({ model: lane.model, reasoning: lane.reasoning }),
      adapter: lane.adapter,
      model: lane.model,
      modelLabel: lane.adapter,
      role: lane.role,
      serviceTier: lane.serviceTier,
      reasoningEffort: lane.reasoning,
      maxFindings: Math.max(1, Math.min(config.maxFindings, entry.kind === 'source' ? 6 : 3)),
      verificationPolicy: 'verify-all',
    }),
  )
  return { packs, truncatedFiles, requiredShards: orderedChunks.length, shardCap: effectiveCap }
}

/**
 * Builds the representative task graph exposed by dry-run output.
 *
 * @param config - Task limits and model assignments used for representative tasks.
 * @returns A bounded example graph that always retains its summary task.
 */
export function defaultTaskGraph(config: TaskGraphConfig): ReviewTask[] {
  const tasks = [
    taskSpec('source', ['src/example.js'], 0, config), taskSpec('tests', ['tests/example.test.js'], 0, config),
    taskSpec('config', ['examples/df12-code-review.yaml'], 0, config), taskSpec('docs', ['docs/users-guide.md'], 0, config),
  ]
  const summary = taskSpec('review-summary', ['src/example.js', 'tests/example.test.js'], 0, config)
  return [...tasks.slice(0, Math.max(0, config.maxTasks - 1)), summary]
}

/**
 * Use the same trusted relation scale in the host and the compiled planner.
 *
 * @module
 */

/** Return zero for unknown relation tags. */
export function relationScore(relation: string): number {
  if (relation === 'changed-call') return 8
  if (relation === 'changed-reference') return 5
  if (relation === 'literal-link') return 3
  return relation === 'import' ? 1 : 0
}

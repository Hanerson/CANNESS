import type { ResolvedTarget } from './spec.js'

/** The comparison shown in Settings before the user stages an approval. */
export interface PendingTargetReview {
  approvalId: string
  operator: string
  declared: ResolvedTarget | null
  detected: ResolvedTarget | null
  detectedSoc: string | null
}

// Host-only display cache. The generator still owns approval validation and
// keeps its scoped evidence separately, including across Host restarts.
const pending = new Map<string, PendingTargetReview>()
const MAX_ENDPOINTS = 32

export function setPendingTargetReview(endpoint: string | undefined, review: PendingTargetReview): void {
  if (!endpoint) return
  pending.delete(endpoint)
  pending.set(endpoint, review)
  const oldest = pending.keys().next().value
  if (pending.size > MAX_ENDPOINTS && oldest !== undefined) pending.delete(oldest)
}

export function readPendingTargetReview(endpoint: string): PendingTargetReview | null {
  return pending.get(endpoint) ?? null
}

export function clearPendingTargetReview(endpoint: string | undefined, approvalId: string): void {
  if (endpoint !== undefined && pending.get(endpoint)?.approvalId === approvalId) pending.delete(endpoint)
}

import type { TaskState } from './policy.js'
import { loadState, readPersistedState, saveGenerationState, saveState } from './state-file.js'
import { workflow } from './workflow.js'
import { workspaceOfStatePath } from './workspace-lock.js'

export function taskSessionId(context: unknown): string | null {
  const id = (context as { agent?: { session?: { id?: unknown } } } | undefined)?.agent?.session?.id
  return typeof id === 'string' && id.trim() !== '' ? id : null
}
export class OwnershipError extends Error {
  readonly blockedBy = 'ownership'
  constructor(
    readonly ownerSession: string,
    readonly session: string | null,
    readonly tool: string,
    readonly completed = false,
  ) {
    super(completed
      ? `${tool}: task is completed by session ${ownerSession}; caller ${session ?? '(unknown session)'} cannot modify it. Start a new task with submit_spec; the completed task's history is kept under .canness/generations/.`
      : `${tool}: ownership conflict: workspace belongs to session ${ownerSession}; caller ${session ?? '(unknown session)'} cannot modify this task. Ask the owner to complete it explicitly with task_ownership (action=complete) before starting a new task here, or use a separate workspace for parallel work.`)
    this.name = 'OwnershipError'
  }
}
/** Synchronous guard: no artifact, budget or owner changes precede this check. */
export function assertTaskOwnership(stateFile: string, tool: string, context: unknown, allowCompleted = false): TaskState {
  const state = loadState(stateFile)
  const session = taskSessionId(context)
  const mayReplaceCompleted = allowCompleted && state.taskStatus === 'completed'
  if (state.taskStatus === 'completed' && !allowCompleted) {
    const error = new OwnershipError(state.ownerSessionId ?? state.completion?.by ?? '(unknown)', session, tool, true)
    saveState(stateFile, { ...state, lastBlocked: { reason: error.message, at: new Date().toISOString(), session, blockedBy: 'ownership', tool } })
    throw error
  }
  if (!mayReplaceCompleted && state.ownerSessionId && state.ownerSessionId !== session) {
    const error = new OwnershipError(state.ownerSessionId, session, tool)
    saveState(stateFile, { ...state, lastBlocked: { reason: error.message, at: new Date().toISOString(), session, blockedBy: 'ownership', tool } })
    throw error
  }
  return state
}
/** Claim only an unowned task; never transfer an existing owner, including on reset. */
export function claimTaskOwnership(stateFile: string, tool: string, context: unknown): TaskState {
  const state = assertTaskOwnership(stateFile, tool, context)
  const session = taskSessionId(context)
  if (state.generationId == null) return state
  if ((!state.ownerSessionId && session) || !state.budgetWindowStartedAt) {
    const next = { ...state, ownerSessionId: state.ownerSessionId ?? session, budgetWindowStartedAt: state.budgetWindowStartedAt ?? new Date().toISOString() }
    saveState(stateFile, next)
    return next
  }
  return state
}

/** Conditions that make explicit completion unsafe. A pass alone is not completion. */
export function completionBlockers(state: TaskState): string[] {
  const blockers: string[] = []
  if (state.pendingStage !== null && state.pendingStage !== undefined) {
    blockers.push(`pending remote stage ${state.pendingStage} is not resolved`)
  }
  if (state.pendingSteer === true) blockers.push('an automatic follow-up is still owed')
  if (state.steerDelivery === 'reserved' || state.steerDelivery === 'uncertain') {
    blockers.push(`automatic follow-up delivery is ${state.steerDelivery}`)
  }
  if (state.lastSubmission?.status === 'pending') blockers.push('submission validation is still pending')
  if (state.requireSubmission === true && state.lastSubmission?.status !== 'validated') {
    blockers.push('required submission validation has not passed')
  }
  return blockers
}

function workflowCompletionBlocker(stateFile: string, state: TaskState): string | null {
  try {
    const flow = workflow(workspaceOfStatePath(stateFile), state, 'status') as { enabled?: boolean; done?: boolean }
    if (flow.enabled === true && flow.done !== true) return 'operator_workflow delivery is not done'
  } catch {
    return 'operator_workflow status is unreadable'
  }
  return null
}

function blockersThatPreventTakeover(state: TaskState): string[] {
  const blockers: string[] = []
  if (state.pendingSteer === true) blockers.push('an automatic follow-up is still owed')
  if (state.steerDelivery === 'reserved' || state.steerDelivery === 'uncertain') {
    blockers.push(`automatic follow-up delivery is ${state.steerDelivery}`)
  }
  if (state.lastSubmission?.status === 'pending') blockers.push('submission validation is still pending')
  return blockers
}

/**
 * Read-only ownership diagnostics. This intentionally uses readPersistedState,
 * never loadState/saveState, so looking at a task cannot create a budget, claim
 * an owner, clear a lock, or change lastBlocked.
 */
export function inspectTaskOwnership(stateFile: string, context: unknown): Record<string, unknown> {
  const read = readPersistedState(stateFile)
  const session = taskSessionId(context)
  if (read.kind === 'missing') {
    return {
      readable: true, task: null, callerSessionId: session,
      guidance: ['There is no task in this workspace. Use submit_spec to create one.'],
    }
  }
  if (read.kind !== 'ok') {
    return {
      readable: false, kind: read.kind, detail: read.detail, task: null, callerSessionId: session,
      guidance: [read.kind === 'corrupt'
        ? 'State is corrupt. Restore it from .canness/generations/<generation>/state.json; do not delete it.'
        : 'State is temporarily unreadable. Repair access and retry; do not replace it with an empty state.'],
    }
  }
  const state = read.state
  const completed = state.taskStatus === 'completed'
  const isOwner = session !== null && state.ownerSessionId === session
  const takeoverBlockers = completed ? ['the task is already completed; start a new task with submit_spec'] : blockersThatPreventTakeover(state)
  const completeBlockers = completed ? ['the task is already completed'] : completionBlockers(state)
  if (!completed) {
    const flowBlocker = workflowCompletionBlocker(stateFile, state)
    if (flowBlocker !== null) completeBlockers.push(flowBlocker)
  }
  return {
    readable: true,
    callerSessionId: session,
    task: {
      generationId: state.generationId,
      operatorName: state.spec?.operator_name ?? null,
      ownerSessionId: state.ownerSessionId ?? null,
      taskStatus: state.taskStatus ?? 'active',
      completion: state.completion ?? null,
      pendingStage: state.pendingStage ?? null,
      pendingSteer: state.pendingSteer === true,
      steerDelivery: state.steerDelivery ?? 'owed',
      heldStop: state.heldStop ?? null,
      requireSubmission: state.requireSubmission === true,
      lastSubmissionStatus: state.lastSubmission?.status ?? null,
      lastBlocked: state.lastBlocked ?? null,
      budgetWindowStartedAt: state.budgetWindowStartedAt ?? null,
      validIterations: state.validIterations,
      bestKernelTimeUs: state.bestKernelTimeUs,
      stateRevision: state.stateRevision ?? 0,
      ownershipHistory: state.ownershipHistory ?? [],
    },
    isOwner,
    canComplete: isOwner && completeBlockers.length === 0,
    completionBlockers: completeBlockers,
    takeover: {
      // A pendingStage is recoverable state, not proof of a live process.
      // Every takeover still requires the caller to verify remote idleness.
      possible: !completed && !!state.ownerSessionId && !!session && !isOwner && takeoverBlockers.length === 0,
      needsExplicitAuthorization: true,
      needsRemoteVerification: true,
      needsExpectedGenerationId: true,
      needsExpectedStateRevision: true,
      blockers: takeoverBlockers,
      guidance: [
        'Inspect the remote host for an active runner/compiler for this generation; do not launch another evaluation.',
        'Get explicit user authorization, then call task_ownership action=takeover with confirm=true, reason, remote_check, expected_generation_id and expected_state_revision from status.',
        'A quiet session, timeout or SSH disconnect alone does not establish that the remote work has stopped.',
      ],
    },
  }
}

function requireExplicitAuthorization(args: { confirm?: boolean }): void {
  if (args.confirm !== true) throw new Error('explicit confirmation is required (confirm=true); ownership and budget were not changed')
}

function requireReason(reason: unknown, defaultValue?: string, label = 'reason'): string {
  const text = typeof reason === 'string' ? reason.trim() : ''
  if (text === '' && defaultValue === undefined) throw new Error(`a non-empty ${label} is required; ownership and budget were not changed`)
  return text || defaultValue!
}

/**
 * Explicitly close a completed task. Its owner, generation archive, counters,
 * report and audit history remain intact; only taskStatus changes. The next
 * submit_spec by any session starts a fresh task and a fresh budget.
 */
export function completeTask(stateFile: string, tool: string, context: unknown, args: { confirm?: boolean; reason?: string }) {
  requireExplicitAuthorization(args)
  const reason = requireReason(args.reason, 'explicit completion')
  const state = assertTaskOwnership(stateFile, tool, context)
  const session = taskSessionId(context)
  if (!session || state.ownerSessionId !== session) throw new Error('only the recorded owner session can complete this task')
  if (state.generationId === null || state.spec === null) throw new Error('there is no task to complete; submit_spec first')
  const blockers = completionBlockers(state)
  const flowBlocker = workflowCompletionBlocker(stateFile, state)
  if (flowBlocker !== null) blockers.push(flowBlocker)
  if (blockers.length > 0) {
    throw new Error(`cannot complete task: ${blockers.join('; ')}. Resolve these stages first; ownership and budget were not changed`)
  }
  const at = new Date().toISOString()
  const next: TaskState = {
    ...state,
    taskStatus: 'completed',
    completion: { at, by: session, reason },
    ownershipHistory: [
      ...(state.ownershipHistory ?? []),
      { at, action: 'completed', generationId: state.generationId, from: session, to: null, by: session, reason },
    ],
    stateRevision: (state.stateRevision ?? 0) + 1,
  }
  saveGenerationState(stateFile, next)
  saveState(stateFile, next)
  return {
    released: true, taskStatus: next.taskStatus, generationId: next.generationId,
    previousOwnerSessionId: session, completion: next.completion, ownershipHistory: next.ownershipHistory,
    guidance: 'The task is archived under .canness/generations/<generationId>/state.json. Another session may now call submit_spec to start a fresh task in this workspace.',
  }
}

/**
 * Atomically transfer ownership of an unfinished task after the caller has
 * verified on the remote host that no attempt is still running and has explicit
 * user authorization. All task work except ownership is preserved.
 */
export function takeoverTask(
  stateFile: string,
  tool: string,
  context: unknown,
  args: {
    confirm?: boolean; reason?: string; remote_check?: string
    expected_generation_id?: string; expected_state_revision?: number
  },
) {
  requireExplicitAuthorization(args)
  const reason = requireReason(args.reason)
  const remoteCheck = requireReason(args.remote_check, undefined, 'remote_check observation')
  const session = taskSessionId(context)
  if (!session) throw new Error('takeover requires a caller session identity')
  const state = loadState(stateFile)
  if (state.generationId === null || state.spec === null) throw new Error('there is no task to take over; submit_spec first')
  if (state.taskStatus === 'completed') throw new Error('the task is already completed; call submit_spec to start a fresh task')
  if (!state.ownerSessionId) throw new Error('the task has no recorded owner; use run_evaluation to claim an unowned legacy task')
  if (state.ownerSessionId === session) throw new Error('caller already owns this task; takeover is unnecessary')
  if (typeof args.expected_generation_id !== 'string' || args.expected_generation_id.trim() === '') {
    throw new Error('expected_generation_id is required to guard against changing the wrong generation')
  }
  if (args.expected_generation_id !== state.generationId) {
    throw new Error(`task changed: expected generation ${args.expected_generation_id}, current generation is ${state.generationId}. Re-read task_ownership status; ownership and budget were not changed`)
  }
  if (typeof args.expected_state_revision !== 'number' || !Number.isInteger(args.expected_state_revision)
    || args.expected_state_revision !== (state.stateRevision ?? 0)) {
    throw new Error(`task changed: expected state revision ${String(args.expected_state_revision)}, current revision is ${state.stateRevision ?? 0}. Re-read task_ownership status; ownership and budget were not changed`)
  }
  const blockers = blockersThatPreventTakeover(state)
  if (blockers.length > 0) {
    throw new Error(`cannot take over task: ${blockers.join('; ')}. Resolve or finish these steps first; ownership and budget were not changed`)
  }
  const at = new Date().toISOString()
  const previousOwner = state.ownerSessionId
  const next: TaskState = {
    ...state,
    ownerSessionId: session,
    ownershipHistory: [
      ...(state.ownershipHistory ?? []),
      { at, action: 'takeover', generationId: state.generationId, from: previousOwner, to: session, by: session, reason, remoteVerification: remoteCheck },
    ],
    stateRevision: (state.stateRevision ?? 0) + 1,
    lastBlocked: state.lastBlocked?.blockedBy === 'ownership' ? null : state.lastBlocked,
  }
  saveGenerationState(stateFile, next)
  saveState(stateFile, next)
  return {
    transferred: true, generationId: next.generationId, previousOwnerSessionId: previousOwner, ownerSessionId: session,
    preserved: {
      budgetWindowStartedAt: next.budgetWindowStartedAt ?? null, validIterations: next.validIterations,
      compileRetries: next.compileRetries, timeouts: next.timeouts, bestKernelTimeUs: next.bestKernelTimeUs,
      pendingStage: next.pendingStage ?? null, heldStop: next.heldStop ?? null,
    },
    ownershipHistory: next.ownershipHistory, stateRevision: next.stateRevision,
    guidance: 'The previous owner can no longer modify this task. Continue it in the new owner session; do not reset the budget or automatically repeat an evaluation.',
  }
}

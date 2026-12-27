import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { apply } from '../src/generator.ts'
import { acquireWorkspace } from '../src/workspace-lock.ts'
import { loadState, saveState } from '../src/state-file.ts'
import type { TaskState } from '../src/policy.ts'

const spec = {
  operator_name: 'Exp', operator_type: 'Elementwise',
  input_specs: [{ name: 'x', shape: ['16'], dtype: 'float32' }],
  output_specs: [{ name: 'y', shape: ['16'], dtype: 'float32' }],
  target_platform: { chip: 'Ascend910B' },
  performance_target: { metric: 'kernel_time', target_us: 20 },
}
const nextSpec = { ...spec, operator_name: 'Abs' }
const session = (id: string) => ({ agent: { session: { id } } })

function setup() {
  const workspace = mkdtempSync(join(tmpdir(), 'canness-lifecycle-'))
  const tools: any[] = []
  apply({ tools: { register(tool: any) { tools.push(tool) } } } as never, { workspace })
  const call = (name: string, args: any, who?: string) => tools.find(tool => tool.name === name).execute(args, who ? session(who) : undefined)
  const stateFile = join(workspace, '.canness', 'state.json')
  return { workspace, call, stateFile }
}

test('only explicit owner completion releases the workspace and fresh work has a fresh budget', async () => {
  const { workspace, call, stateFile } = setup()
  const submitted = await call('submit_spec', { spec }, 'session-A')
  const started = loadState(stateFile)
  saveState(stateFile, {
    ...started,
    taskStatus: 'active',
    validIterations: 3,
    compileRetries: 1,
    timeouts: 1,
    negativeStreak: 1,
    bestKernelTimeUs: 42.5,
    previousPassKernelTimeUs: 43,
    lastPassKernelTimeUs: 42.5,
    budgetWindowStartedAt: '2026-12-17T00:00:00.000Z',
    heldStop: 'targetMet',
    stateRevision: 5,
  })
  const before = loadState(stateFile)
  await expect(call('submit_spec', { spec: nextSpec, reset: true }, 'session-B')).rejects.toThrow(/ownership.*session-A.*session-B/)
  expect(loadState(stateFile)).toMatchObject({
    generationId: before.generationId, ownerSessionId: 'session-A', validIterations: 3,
    bestKernelTimeUs: 42.5, budgetWindowStartedAt: before.budgetWindowStartedAt, taskStatus: 'active',
  })
  const activeRaw = readFileSync(stateFile, 'utf8')
  await expect(call('task_ownership', { action: 'complete', reason: 'done' }, 'session-A')).rejects.toThrow(/confirmation/)
  expect(readFileSync(stateFile, 'utf8')).toBe(activeRaw)
  await expect(call('task_ownership', { action: 'complete', confirm: true }, 'session-B')).rejects.toThrow(/ownership.*session-A.*session-B/)
  saveState(stateFile, before)
  saveState(stateFile, { ...before, pendingStage: 'run_evaluation' })
  await expect(call('task_ownership', { action: 'complete', confirm: true, reason: 'done' }, 'session-A'))
    .rejects.toThrow(/pending remote stage/)
  expect(loadState(stateFile)).toMatchObject({ taskStatus: 'active', ownerSessionId: 'session-A', validIterations: 3 })
  saveState(stateFile, before)
  const completed = await call('task_ownership', { action: 'complete', confirm: true, reason: 'user accepted delivery' }, 'session-A')
  expect(completed).toMatchObject({ released: true, taskStatus: 'completed', generationId: before.generationId })
  const archived = loadState(stateFile)
  expect(archived).toMatchObject({
    taskStatus: 'completed', ownerSessionId: 'session-A', validIterations: 3, bestKernelTimeUs: 42.5,
    stateRevision: 6, completion: { by: 'session-A', reason: 'user accepted delivery' },
  })
  expect(archived.ownershipHistory?.at(-1)).toMatchObject({ action: 'completed', from: 'session-A', to: null, generationId: before.generationId })
  expect(loadState(join(workspace, '.canness', 'generations', before.generationId!, 'state.json'))).toMatchObject({
    taskStatus: 'completed', validIterations: 3, bestKernelTimeUs: 42.5,
    completion: { by: 'session-A', reason: 'user accepted delivery' },
  })
  // Even the old owner cannot modify a completed task; both old and new callers must start fresh work.
  await expect(call('write_operator', { host: 'late write' }, 'session-A')).rejects.toThrow(/completed.*session-A/)
  await expect(call('operator_workflow', { action: 'start', note: 'late' }, 'session-A')).rejects.toThrow(/completed/)
  expect(loadState(stateFile)).toMatchObject({ ownerSessionId: 'session-A', taskStatus: 'completed', validIterations: 3 })
  const fresh = await call('submit_spec', { spec: nextSpec }, 'session-B')
  expect(fresh).toMatchObject({ operator_name: 'Abs', carriedOver: false })
  expect(fresh.generationId).not.toBe(submitted.generationId)
  const after = loadState(stateFile)
  expect(after).toMatchObject({
    ownerSessionId: 'session-B', taskStatus: 'active', completion: null, validIterations: 0,
    compileRetries: 0, timeouts: 0, bestKernelTimeUs: null, pendingStage: null, stateRevision: 0,
  })
  expect(after.ownershipHistory).toEqual([])
  expect(after.budgetWindowStartedAt).not.toBe(before.budgetWindowStartedAt)
  expect(after.spec?.operator_name).toBe('Abs')
  expect(loadState(join(workspace, '.canness', 'generations', before.generationId!, 'state.json')))
    .toMatchObject({ taskStatus: 'completed', ownerSessionId: 'session-A', validIterations: 3 })
})

test('a passing report, targetMet, heldStop or reset does not release an active task', async () => {
  const { call, stateFile } = setup()
  await call('submit_spec', { spec }, 'session-A')
  const state = loadState(stateFile)
  saveState(stateFile, {
    ...state,
    validIterations: 1,
    bestKernelTimeUs: 12,
    heldStop: 'targetMet',
    lastReport: {
      generationId: state.generationId!, status: 'pass', compile: { ok: true, log: '' },
      correctness: { ok: true, maxRelativeError: 0 }, performance: { kernelTimeUs: 12, targetUs: 20 },
      analysis: null, summary: 'target met',
    },
  })
  await expect(call('submit_spec', { spec: nextSpec, reset: true }, 'session-B')).rejects.toThrow(/ownership/)
  const unchanged = loadState(stateFile)
  expect(unchanged).toMatchObject({ ownerSessionId: 'session-A', taskStatus: 'active', validIterations: 1, bestKernelTimeUs: 12 })
  const diagnosis = await call('task_ownership', { action: 'status' }, 'session-B')
  expect(diagnosis.task).toMatchObject({ ownerSessionId: 'session-A', taskStatus: 'active', heldStop: 'targetMet' })
  expect(diagnosis.canComplete).toBe(false)
  // The owner continues the same task under the existing budget rules.
  const continued = await call('submit_spec', { spec }, 'session-A')
  expect(continued.carriedOver).toBe(true)
  expect(loadState(stateFile)).toMatchObject({ ownerSessionId: 'session-A', validIterations: 1, bestKernelTimeUs: 12, taskStatus: 'active' })
})

test('explicit completion cannot bypass an unfinished reviewed workflow', async () => {
  const { call, stateFile } = setup()
  await call('submit_spec', { spec }, 'session-A')
  await call('operator_workflow', { action: 'start', note: 'begin reviewed delivery' }, 'session-A')
  const blocked = await call('task_ownership', { action: 'status' }, 'session-A')
  expect(blocked.canComplete).toBe(false)
  expect(blocked.completionBlockers).toContain('operator_workflow delivery is not done')
  await expect(call('task_ownership', { action: 'complete', confirm: true, reason: 'try early' }, 'session-A'))
    .rejects.toThrow(/operator_workflow delivery is not done/)
  expect(loadState(stateFile)).toMatchObject({ ownerSessionId: 'session-A', taskStatus: 'active' })
  await call('operator_workflow', { action: 'disable', note: 'user explicitly abandons reviewed gate for this task' }, 'session-A')
  await expect(call('task_ownership', { action: 'complete', confirm: true, reason: 'owner finished' }, 'session-A'))
    .resolves.toMatchObject({ released: true })
  expect(loadState(stateFile).taskStatus).toBe('completed')
})

test('after explicit completion, competing new submissions grant ownership to only one session', async () => {
  const { workspace, call, stateFile } = setup()
  const first = await call('submit_spec', { spec }, 'session-A')
  await call('task_ownership', { action: 'complete', confirm: true, reason: 'hand over workspace' }, 'session-A')
  const attempts = await Promise.allSettled([
    call('submit_spec', { spec: nextSpec }, 'session-B'),
    call('submit_spec', { spec: nextSpec }, 'session-C'),
  ])
  expect(attempts.filter(item => item.status === 'fulfilled')).toHaveLength(1)
  expect(attempts.filter(item => item.status === 'rejected')).toHaveLength(1)
  const winner = attempts.find(item => item.status === 'fulfilled')!.value
  expect(winner.generationId).not.toBe(first.generationId)
  const wonBy = loadState(stateFile).ownerSessionId
  expect(['session-B', 'session-C']).toContain(wonBy)
  expect(loadState(stateFile)).toMatchObject({ ownerSessionId: wonBy, taskStatus: 'active', validIterations: 0 })
  expect(loadState(join(workspace, '.canness', 'generations', first.generationId!, 'state.json')))
    .toMatchObject({ ownerSessionId: 'session-A', taskStatus: 'completed' })
})

test('takeover is locked, authorized, verified, CAS-guarded, audited and preserves recovery state', async () => {
  const { workspace, call, stateFile } = setup()
  await call('submit_spec', { spec }, 'session-A')
  const original = loadState(stateFile)
  const generationId = original.generationId!
  const prepared: TaskState = {
    ...original,
    ownerSessionId: 'session-A',
    validIterations: 5,
    compileRetries: 2,
    timeouts: 1,
    negativeStreak: 2,
    infrastructureStreak: 1,
    transportStreak: 0,
    bestKernelTimeUs: 12.34,
    previousPassKernelTimeUs: 13.5,
    lastPassKernelTimeUs: 12.34,
    recentKernelTimeUs: [15, 13.5, 12.34],
    heldStop: 'stalled',
    pendingStage: 'run_evaluation',
    pendingSteer: false,
    budgetWindowStartedAt: '2026-12-16T08:00:00.000Z',
    stateRevision: 7,
    lastBlocked: { reason: 'old conflict', at: '2026-12-16T09:00:00.000Z', session: 'session-B', blockedBy: 'ownership' },
  }
  saveState(stateFile, prepared)
  const raw = readFileSync(stateFile, 'utf8')
  const diagnosis = await call('task_ownership', { action: 'status' }, 'session-B')
  expect(diagnosis).toMatchObject({
    readable: true, isOwner: false, canComplete: false,
    task: {
      generationId, ownerSessionId: 'session-A', pendingStage: 'run_evaluation', pendingSteer: false,
      lastSubmissionStatus: null, budgetWindowStartedAt: prepared.budgetWindowStartedAt,
      validIterations: 5, bestKernelTimeUs: 12.34, stateRevision: 7,
    },
    takeover: { possible: true, needsExplicitAuthorization: true, needsRemoteVerification: true, needsExpectedStateRevision: true },
  })
  expect(readFileSync(stateFile, 'utf8')).toBe(raw) // status is strictly read-only
  const good = {
    action: 'takeover', confirm: true, reason: 'user authorized recovery in session B',
    remote_check: 'SSH looked up generation; no runner or compiler process remains and no attempt is active',
    expected_generation_id: generationId, expected_state_revision: 7,
  }
  for (const args of [
    { ...good, confirm: false }, { ...good, reason: '   ' }, { ...good, remote_check: '' },
    { ...good, expected_generation_id: 'gen-wrong' }, { ...good, expected_state_revision: 6 },
  ]) {
    await expect(call('task_ownership', args, 'session-B')).rejects.toThrow()
    expect(readFileSync(stateFile, 'utf8')).toBe(raw)
  }
  for (const patch of [
    { pendingSteer: true }, { steerDelivery: 'reserved' as const }, { steerDelivery: 'uncertain' as const },
    { lastSubmission: { status: 'pending' } },
  ]) {
    saveState(stateFile, { ...prepared, ...patch })
    const blockedRaw = readFileSync(stateFile, 'utf8')
    await expect(call('task_ownership', good, 'session-B')).rejects.toThrow(/cannot take over task/)
    expect(readFileSync(stateFile, 'utf8')).toBe(blockedRaw)
  }
  saveState(stateFile, prepared)
  const held = acquireWorkspace(workspace, 'exclusive')
  try {
    await expect(call('task_ownership', good, 'session-B')).rejects.toThrow(/already being evaluated/)
  } finally { held() }
  expect(readFileSync(stateFile, 'utf8')).toBe(raw)
  const result = await call('task_ownership', good, 'session-B')
  expect(result).toMatchObject({
    transferred: true, generationId, previousOwnerSessionId: 'session-A', ownerSessionId: 'session-B',
    preserved: {
      budgetWindowStartedAt: prepared.budgetWindowStartedAt, validIterations: 5,
      bestKernelTimeUs: 12.34, pendingStage: 'run_evaluation', heldStop: 'stalled',
      compileRetries: 2, timeouts: 1,
    },
    stateRevision: 8,
  })
  expect(result.ownershipHistory.at(-1)).toMatchObject({
    action: 'takeover', generationId, from: 'session-A', to: 'session-B', by: 'session-B',
    reason: good.reason, remoteVerification: good.remote_check,
  })
  expect(Date.parse(result.ownershipHistory.at(-1).at)).not.toBeNaN()
  const transferred = loadState(stateFile)
  expect(transferred).toMatchObject({
    ownerSessionId: 'session-B', generationId, stateRevision: 8, taskStatus: 'active',
    validIterations: 5, compileRetries: 2, timeouts: 1, negativeStreak: 2, infrastructureStreak: 1,
    bestKernelTimeUs: 12.34, previousPassKernelTimeUs: 13.5, lastPassKernelTimeUs: 12.34,
    recentKernelTimeUs: [15, 13.5, 12.34], heldStop: 'stalled', pendingStage: 'run_evaluation',
    budgetWindowStartedAt: prepared.budgetWindowStartedAt, lastBlocked: null,
  })
  expect(transferred.spec).toEqual(prepared.spec)
  expect(loadState(join(workspace, '.canness', 'generations', generationId, 'state.json'))).toEqual(transferred)
  // A late write from the old owner must not overwrite the transferred state/budget.
  await expect(call('write_operator', { host: 'late write from A' }, 'session-A')).rejects.toThrow(/ownership.*session-B.*session-A/)
  expect(loadState(stateFile)).toMatchObject({
    ownerSessionId: 'session-B', generationId, stateRevision: 8, validIterations: 5,
    bestKernelTimeUs: 12.34, pendingStage: 'run_evaluation',
  })
  const continued = await call('submit_spec', { spec }, 'session-B')
  expect(continued.carriedOver).toBe(true)
  expect(loadState(stateFile)).toMatchObject({
    ownerSessionId: 'session-B', validIterations: 5, bestKernelTimeUs: 12.34, stateRevision: 8,
  })
  expect(loadState(stateFile).ownershipHistory).toHaveLength(1)
})

test('simultaneous takeovers compare-and-swap: only one caller succeeds', async () => {
  const { call, stateFile } = setup()
  await call('submit_spec', { spec }, 'session-A')
  const state = loadState(stateFile)
  const diagnoses = await Promise.all(['session-B', 'session-C'].map(who => call('task_ownership', { action: 'status' }, who)))
  expect(diagnoses.map(item => item.task.stateRevision)).toEqual([0, 0])
  const request = (who: string) => call('task_ownership', {
    action: 'takeover', confirm: true, reason: `${who} authorized recovery`,
    remote_check: 'verified idle on the remote host; no active attempt', expected_generation_id: state.generationId,
    expected_state_revision: 0,
  }, who)
  const results = await Promise.allSettled([request('session-B'), request('session-C')])
  expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
  expect(results.filter(result => result.status === 'rejected')).toHaveLength(1)
  const winner = results.find(result => result.status === 'fulfilled')!.value.ownerSessionId
  expect(['session-B', 'session-C']).toContain(winner)
  const final = loadState(stateFile)
  expect(final).toMatchObject({ ownerSessionId: winner, generationId: state.generationId, stateRevision: 1 })
  expect(final.ownershipHistory).toHaveLength(1)
  expect(final.ownershipHistory![0]).toMatchObject({ from: 'session-A', to: winner })
})

test('historical ownership state without new fields reads as active and supports audited takeover', async () => {
  const { call, stateFile } = setup()
  await call('submit_spec', { spec }, 'session-A')
  const raw = JSON.parse(readFileSync(stateFile, 'utf8'))
  delete raw.taskStatus
  delete raw.completion
  delete raw.ownershipHistory
  delete raw.stateRevision
  writeFileSync(stateFile, JSON.stringify(raw, null, 2))
  const before = readFileSync(stateFile, 'utf8')
  const diagnosis = await call('task_ownership', { action: 'status' }, 'session-B')
  expect(diagnosis).toMatchObject({
    readable: true, task: { ownerSessionId: 'session-A', taskStatus: 'active', stateRevision: 0, ownershipHistory: [], completion: null },
  })
  expect(readFileSync(stateFile, 'utf8')).toBe(before)
  await expect(call('submit_spec', { spec: nextSpec, reset: true }, 'session-B')).rejects.toThrow(/ownership/)
  const rawWithBlock = JSON.parse(readFileSync(stateFile, 'utf8'))
  delete rawWithBlock.taskStatus; delete rawWithBlock.completion; delete rawWithBlock.ownershipHistory; delete rawWithBlock.stateRevision
  writeFileSync(stateFile, JSON.stringify(rawWithBlock, null, 2))
  const result = await call('task_ownership', {
    action: 'takeover', confirm: true, reason: 'authorized recovery', remote_check: 'verified no active remote attempt',
    expected_generation_id: raw.generationId, expected_state_revision: 0,
  }, 'session-B')
  expect(result).toMatchObject({ transferred: true, ownerSessionId: 'session-B', stateRevision: 1 })
  expect(loadState(stateFile).ownershipHistory).toHaveLength(1)
})

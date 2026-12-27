import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { emptyState, type StopReason, type TaskState } from './policy.js'
import { parseReport, type EvalReport, type ResultStatus } from './report.js'
import { acquireWorkspace, workspaceOfStatePath } from './workspace-lock.js'

const STATUSES: readonly ResultStatus[] = ['pass', 'compile_fail', 'accuracy_fail', 'perf_fail', 'timeout', 'error']
const COUNTERS = ['validIterations', 'compileRetries', 'timeouts', 'negativeStreak', 'infrastructureStreak', 'transportStreak', 'steerCount', 'lastSteerAt', 'forcedRunsAfterStop', 'stateRevision'] as const
const NULLABLE_NUMBERS = ['bestKernelTimeUs', 'previousPassKernelTimeUs', 'lastPassKernelTimeUs', 'targetRelaxedUs'] as const
const NULLABLE_STRINGS = ['generationId', 'ownerSessionId', 'packageHash', 'lastEvaluatedHash', 'lastResultsPath', 'comparisonBasis', 'budgetWindowStartedAt', 'steerReservationId'] as const
const SOFT_STOPS: readonly StopReason[] = ['targetMet', 'stalled', 'converged']

export class StateReadError extends Error {
  readonly kind: 'corrupt' | 'unavailable'
  constructor(kind: 'corrupt' | 'unavailable', detail: string) {
    super(kind === 'corrupt'
      ? `评测状态已损坏（${detail}）。自动续轮和受管写入已停止。请从 .canness/generations/<generation>/state.json 恢复原文件，不要删除 state.json，删除会变成一份新的空预算。`
      : `评测状态暂时无法读取（${detail}）。自动续轮和受管写入已停止。恢复文件权限或关闭占用该文件的程序后重试，不要新建空预算。`)
    this.name = 'StateReadError'
    this.kind = kind
  }
}

export type StateRead =
  | { kind: 'missing' }
  | { kind: 'ok'; state: TaskState }
  | { kind: 'corrupt'; detail: string }
  | { kind: 'unavailable'; detail: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function fail(detail: string): never {
  throw new Error(detail)
}

function counter(raw: Record<string, unknown>, key: typeof COUNTERS[number], fallback: number): number {
  if (!Object.prototype.hasOwnProperty.call(raw, key)) return fallback
  const value = raw[key]
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value
  fail(`${key} is present but not a non-negative finite number`)
}

function nullableNumber(raw: Record<string, unknown>, key: typeof NULLABLE_NUMBERS[number], fallback: number | null): number | null {
  if (!Object.prototype.hasOwnProperty.call(raw, key)) return fallback
  const value = raw[key]
  if (value === null) return null
  if (typeof value === 'number' && Number.isFinite(value)) return value
  fail(`${key} is present but not a finite number or null`)
}

function nullableString(raw: Record<string, unknown>, key: typeof NULLABLE_STRINGS[number], fallback: string | null): string | null {
  if (!Object.prototype.hasOwnProperty.call(raw, key)) return fallback
  const value = raw[key]
  if (value === null) return null
  if (typeof value === 'string') return value
  fail(`${key} is present but not a string or null`)
}

function readReport(value: unknown): EvalReport | null {
  if (value == null) return null
  if (!isRecord(value)) fail('lastReport is not an object')
  if (typeof value.status !== 'string' || !STATUSES.includes(value.status as ResultStatus)) fail('lastReport.status is missing or invalid')
  if (!isRecord(value.compile) || !isRecord(value.correctness) || !isRecord(value.performance)) {
    fail('lastReport is missing compile, correctness, or performance')
  }
  const parsed = parseReport(value)
  if (parsed.summary.startsWith('malformed result:')) fail(parsed.summary)
  return parsed
}

/** Read a task file without creating or rewriting it. */
export function readPersistedState(path: string): StateRead {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return { kind: 'missing' }
    if (code === 'EACCES' || code === 'EPERM' || code === 'EISDIR' || code === 'EBUSY') {
      return { kind: 'unavailable', detail: code }
    }
    return { kind: 'unavailable', detail: error instanceof Error ? error.message : 'unknown' }
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (error) {
    return { kind: 'corrupt', detail: error instanceof Error ? error.message : 'invalid JSON' }
  }
  if (!isRecord(raw)) return { kind: 'corrupt', detail: 'state is not an object' }
  try {
    const base = emptyState()
    const recent = Object.prototype.hasOwnProperty.call(raw, 'recentKernelTimeUs') ? raw.recentKernelTimeUs : base.recentKernelTimeUs
    if (!Array.isArray(recent) || recent.some(item => typeof item !== 'number' || !Number.isFinite(item))) {
      fail('recentKernelTimeUs must be an array of finite numbers when present')
    }
    const pendingSteer = Object.prototype.hasOwnProperty.call(raw, 'pendingSteer') ? raw.pendingSteer : base.pendingSteer
    if (typeof pendingSteer !== 'boolean') fail('pendingSteer must be a boolean when present')
    const requireSubmission = Object.prototype.hasOwnProperty.call(raw, 'requireSubmission') ? raw.requireSubmission : undefined
    if (requireSubmission !== undefined && typeof requireSubmission !== 'boolean') fail('requireSubmission must be a boolean when present')
    const pendingStage = Object.prototype.hasOwnProperty.call(raw, 'pendingStage') ? raw.pendingStage : null
    if (pendingStage !== null && pendingStage !== 'run_evaluation') fail('pendingStage is invalid')
    const delivery = Object.prototype.hasOwnProperty.call(raw, 'steerDelivery') ? raw.steerDelivery : 'owed'
    if (delivery !== 'owed' && delivery !== 'reserved' && delivery !== 'uncertain' && delivery !== 'delivered') {
      fail('steerDelivery is invalid')
    }
    const heldStop = Object.prototype.hasOwnProperty.call(raw, 'heldStop') ? raw.heldStop : null
    if (heldStop !== null && (typeof heldStop !== 'string' || !SOFT_STOPS.includes(heldStop as StopReason))) {
      fail('heldStop is invalid')
    }
    const taskStatus = Object.prototype.hasOwnProperty.call(raw, 'taskStatus') ? raw.taskStatus : base.taskStatus
    if (taskStatus !== 'active' && taskStatus !== 'completed') fail('taskStatus is invalid')
    let completion: TaskState['completion'] = null
    if (Object.prototype.hasOwnProperty.call(raw, 'completion') && raw.completion !== null) {
      const record = raw.completion
      if (!isRecord(record) || typeof record.at !== 'string' || typeof record.by !== 'string' || typeof record.reason !== 'string') {
        fail('completion is invalid')
      }
      completion = { at: record.at, by: record.by, reason: record.reason }
    }
    if (taskStatus === 'completed' && completion === null) fail('completed task is missing completion audit')
    const historyRaw = Object.prototype.hasOwnProperty.call(raw, 'ownershipHistory') ? raw.ownershipHistory : []
    if (!Array.isArray(historyRaw)) fail('ownershipHistory must be an array')
    const ownershipHistory: NonNullable<TaskState['ownershipHistory']> = historyRaw.map(item => {
      if (!isRecord(item) || (item.action !== 'completed' && item.action !== 'takeover')
        || typeof item.at !== 'string' || typeof item.reason !== 'string'
        || (item.generationId !== null && typeof item.generationId !== 'string')
        || (item.from !== null && typeof item.from !== 'string')
        || (item.to !== null && typeof item.to !== 'string')
        || (item.by !== null && typeof item.by !== 'string')) fail('ownershipHistory entry is invalid')
      if (item.remoteVerification !== undefined && typeof item.remoteVerification !== 'string') {
        fail('ownershipHistory remoteVerification is invalid')
      }
      return {
        at: item.at, action: item.action, generationId: item.generationId,
        from: item.from, to: item.to, by: item.by, reason: item.reason,
        ...(item.remoteVerification !== undefined ? { remoteVerification: item.remoteVerification } : {}),
      }
    })
    const stateRevision = counter(raw, 'stateRevision', base.stateRevision ?? 0)
    let evaluationBinding: TaskState['evaluationBinding'] = null
    if (Object.prototype.hasOwnProperty.call(raw, 'evaluationBinding') && raw.evaluationBinding !== null) {
      const binding = raw.evaluationBinding
      if (!isRecord(binding) || typeof binding.endpoint !== 'string' || typeof binding.device !== 'string'
        || typeof binding.hostFingerprint !== 'string' || typeof binding.soc !== 'string') {
        fail('evaluationBinding is invalid')
      }
      evaluationBinding = {
        endpoint: binding.endpoint, device: binding.device, hostFingerprint: binding.hostFingerprint, soc: binding.soc,
      }
    }
    if (Object.prototype.hasOwnProperty.call(raw, 'spec') && raw.spec !== null && !isRecord(raw.spec)) fail('spec is invalid')
    if (Object.prototype.hasOwnProperty.call(raw, 'lastBlocked') && raw.lastBlocked !== null && !isRecord(raw.lastBlocked)) {
      fail('lastBlocked is invalid')
    }
    if (Object.prototype.hasOwnProperty.call(raw, 'lastSubmission') && raw.lastSubmission !== null && !isRecord(raw.lastSubmission)) {
      fail('lastSubmission is invalid')
    }
    const state: TaskState = {
      ...base,
      generationId: nullableString(raw, 'generationId', base.generationId),
      spec: Object.prototype.hasOwnProperty.call(raw, 'spec') ? raw.spec as TaskState['spec'] : base.spec,
      validIterations: counter(raw, 'validIterations', base.validIterations),
      compileRetries: counter(raw, 'compileRetries', base.compileRetries),
      timeouts: counter(raw, 'timeouts', base.timeouts),
      infrastructureStreak: counter(raw, 'infrastructureStreak', base.infrastructureStreak ?? 0),
      transportStreak: counter(raw, 'transportStreak', base.transportStreak ?? 0),
      negativeStreak: counter(raw, 'negativeStreak', base.negativeStreak),
      bestKernelTimeUs: nullableNumber(raw, 'bestKernelTimeUs', base.bestKernelTimeUs),
      previousPassKernelTimeUs: nullableNumber(raw, 'previousPassKernelTimeUs', base.previousPassKernelTimeUs),
      lastPassKernelTimeUs: nullableNumber(raw, 'lastPassKernelTimeUs', base.lastPassKernelTimeUs),
      recentKernelTimeUs: recent,
      targetRelaxedUs: nullableNumber(raw, 'targetRelaxedUs', base.targetRelaxedUs ?? null),
      ownerSessionId: nullableString(raw, 'ownerSessionId', base.ownerSessionId ?? null),
      taskStatus,
      completion,
      ownershipHistory,
      stateRevision,
      pendingSteer,
      steerCount: counter(raw, 'steerCount', base.steerCount ?? 0),
      lastSteerAt: counter(raw, 'lastSteerAt', base.lastSteerAt ?? 0),
      steerDelivery: delivery,
      steerReservationId: nullableString(raw, 'steerReservationId', null),
      packageHash: nullableString(raw, 'packageHash', base.packageHash ?? null),
      lastEvaluatedHash: nullableString(raw, 'lastEvaluatedHash', base.lastEvaluatedHash ?? null),
      lastResultsPath: nullableString(raw, 'lastResultsPath', base.lastResultsPath ?? null),
      forcedRunsAfterStop: counter(raw, 'forcedRunsAfterStop', base.forcedRunsAfterStop ?? 0),
      comparisonBasis: nullableString(raw, 'comparisonBasis', base.comparisonBasis ?? null) ?? undefined,
      budgetWindowStartedAt: nullableString(raw, 'budgetWindowStartedAt', base.budgetWindowStartedAt ?? null),
      lastBlocked: Object.prototype.hasOwnProperty.call(raw, 'lastBlocked') ? raw.lastBlocked as TaskState['lastBlocked'] : base.lastBlocked,
      pendingStage,
      requireSubmission,
      lastSubmission: Object.prototype.hasOwnProperty.call(raw, 'lastSubmission') ? raw.lastSubmission as TaskState['lastSubmission'] : base.lastSubmission,
      heldStop: heldStop as TaskState['heldStop'],
      evaluationBinding,
      lastReport: readReport(Object.prototype.hasOwnProperty.call(raw, 'lastReport') ? raw.lastReport : null),
    }
    return { kind: 'ok', state }
  } catch (error) {
    return { kind: 'corrupt', detail: error instanceof Error ? error.message : 'invalid state' }
  }
}

export function loadState(path: string): TaskState {
  const read = readPersistedState(path)
  if (read.kind === 'missing') return emptyState()
  if (read.kind === 'ok') return read.state
  throw new StateReadError(read.kind, read.detail)
}

export function saveState(path: string, state: TaskState): void {
  const release = acquireWorkspace(workspaceOfStatePath(path), 'nested')
  try {
    writeStateJson(path, state)
  } finally {
    release()
  }
}

export function writeStateJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true })
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, JSON.stringify(value, null, 2), { flag: 'wx' })
    renameSync(temporary, path)
  } finally {
    rmSync(temporary, { force: true })
  }
}

export function saveGenerationState(path: string, state: TaskState): void {
  if (state.generationId === null || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(state.generationId)) {
    throw new Error('cannot archive an invalid generation ID')
  }
  saveState(join(dirname(path), 'generations', state.generationId, 'state.json'), state)
}

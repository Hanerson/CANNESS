import { parseAnalysis, type PerformanceAnalysis } from './analysis.js'

export type ResultStatus = 'pass' | 'compile_fail' | 'accuracy_fail' | 'perf_fail' | 'timeout' | 'error'

/** A lossless JSON value, structurally matching the tool schema's `json` node. */
export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }

/**
 * Traceability record written by the remote runner (issue i11.12).
 * `params` is the free-form compile/tiling parameter set the package carried.
 */
export interface RunRecord {
  timestamp: string
  host: string
  params: { [key: string]: JsonValue }
  toolchain: string
  durationMs: number
}

export interface EvalReport {
  generationId: string
  status: ResultStatus
  compile: { ok: boolean; log: string }
  correctness: { ok: boolean; maxRelativeError: number | null }
  performance: { kernelTimeUs: number | null; targetUs: number | null }
  analysis: PerformanceAnalysis | null
  /** Present when the remote runner wrote it; older results omit it. */
  runRecord?: RunRecord
  /** Local duplicate guard returned the previous report without using SSH. */
  duplicate?: boolean
  blockedBy?: 'policy' | 'transport' | 'ownership' | 'validation'
  budget?: JsonValue
  ownerSession?: string | null
  stopReason?: string
  policyEvidence?: JsonValue
  summary: string
}

const STATUSES: readonly ResultStatus[] = ['pass', 'compile_fail', 'accuracy_fail', 'perf_fail', 'timeout', 'error']

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function malformedReport(generationId: string, detail: string): EvalReport {
  return {
    generationId,
    status: 'error',
    compile: { ok: false, log: '' },
    correctness: { ok: false, maxRelativeError: null },
    performance: { kernelTimeUs: null, targetUs: null },
    analysis: null,
    summary: `malformed result: ${detail}`,
  }
}

export function stoppedReport(generationId: string, reason: string): EvalReport {
  return {
    generationId,
    status: 'error',
    compile: { ok: false, log: '' },
    correctness: { ok: false, maxRelativeError: null },
    performance: { kernelTimeUs: null, targetUs: null },
    analysis: null,
    summary: `stopped: ${reason}`,
  }
}

export function timeoutReport(generationId: string, timeoutSec: number): EvalReport {
  return {
    generationId,
    status: 'timeout',
    compile: { ok: false, log: '' },
    correctness: { ok: false, maxRelativeError: null },
    performance: { kernelTimeUs: null, targetUs: null },
    analysis: null,
    summary: `timed out after ${timeoutSec}s`,
  }
}

function numOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** Keep the tail, matching the runner, so a hostile log cannot exhaust the turn. */
function clipTail(value: string, limit: number): string {
  return value.length <= limit ? value : value.slice(-limit)
}

/**
 * A report whose fields disagree about what happened.
 *
 * `status: pass` plus a kernel time and no successful correctness check used
 * to satisfy `targetMet`. Omitted fields stay legal so older results still
 * parse; an explicit disagreement does not.
 */
function contractViolation(raw: Record<string, unknown>): string | null {
  const correctness = isRecord(raw.correctness) ? raw.correctness : undefined
  const performance = isRecord(raw.performance) ? raw.performance : undefined
  const kernel = performance ? numOrNull(performance.kernelTimeUs) : null
  if (raw.status === 'pass' && kernel != null && correctness?.ok !== true) {
    return 'pass reports a kernel time without correctness.ok true'
  }
  if (raw.status === 'accuracy_fail' && correctness?.ok === true) return 'accuracy_fail disagrees with correctness.ok'
  if (raw.status === 'compile_fail' && isRecord(raw.compile) && raw.compile.ok === true) {
    return 'compile_fail disagrees with compile.ok'
  }
  return null
}

function parseRunRecord(raw: unknown): RunRecord | undefined {
  if (!isRecord(raw)) return undefined
  const timestamp = typeof raw.timestamp === 'string' ? raw.timestamp : ''
  const host = typeof raw.host === 'string' ? raw.host : ''
  const toolchain = typeof raw.toolchain === 'string' ? raw.toolchain : ''
  const durationMs = numOrNull(raw.durationMs)
  if (timestamp === '' || host === '' || toolchain === '' || durationMs == null) return undefined
  if (!isRecord(raw.params)) return undefined
  return { timestamp, host, params: raw.params as { [key: string]: JsonValue }, toolchain, durationMs }
}

export type LiveAdmission = { ok: true; report: EvalReport } | { ok: false; reason: string }

/** The attempt the caller started. A report that names a different phase is not admitted. */
export type LivePhase = 'evaluation' | 'compile-only' | 'accuracy-only'

function positiveOrEmpty(value: unknown, label: string): string | null {
  if (value == null) return null
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return null
  return `${label} must be a positive finite number`
}

function phaseName(raw: Record<string, unknown>): string | null {
  if (!isRecord(raw.runRecord) || !isRecord(raw.runRecord.params)) return null
  return typeof raw.runRecord.params.phase === 'string' ? raw.runRecord.params.phase : null
}

/**
 * A live `pass` has to match the phase the caller started.
 * Formal evaluation needs a compile, a correctness check, and a measured time.
 * `kernelTimeUs: null` is legal only for a diagnostic phase.
 */
function passPhaseViolation(raw: Record<string, unknown>, expected: LivePhase): string | null {
  if (raw.status !== 'pass') return null
  const compileOk = isRecord(raw.compile) && raw.compile.ok === true
  const correctnessOk = isRecord(raw.correctness) && raw.correctness.ok === true
  const kernel = isRecord(raw.performance) ? numOrNull(raw.performance.kernelTimeUs) : null
  if (expected === 'compile-only') return compileOk ? null : 'compile-only pass requires compile.ok'
  if (!compileOk) return `${expected} pass requires compile.ok`
  if (!correctnessOk) return `${expected} pass requires correctness.ok`
  if (expected === 'evaluation' && kernel == null) return 'formal pass requires a positive kernelTimeUs'
  return null
}

/**
 * Admit one live runner result before it can change a budget.
 *
 * Historical files still use `parseReport`. A live result must name this
 * attempt, match the caller's phase, and agree with itself. An incomplete or
 * contradictory payload is diagnostic only and must not fold the formal budget.
 */
export function admitLiveReport(raw: unknown, generationId: string, expected: LivePhase = 'evaluation'): LiveAdmission {
  if (!isRecord(raw)) return { ok: false, reason: 'result is not an object' }
  if (raw.generationId !== generationId) return { ok: false, reason: 'result generation does not match this attempt' }
  const phase = phaseName(raw)
  if (phase !== null && phase !== expected) return { ok: false, reason: 'result phase does not match this attempt' }
  if (typeof raw.status !== 'string' || !STATUSES.includes(raw.status as ResultStatus)) {
    return { ok: false, reason: 'result status is missing or invalid' }
  }
  if (!isRecord(raw.compile) || typeof raw.compile.ok !== 'boolean') return { ok: false, reason: 'result compile.ok is missing' }
  if (expected !== 'compile-only') {
    if (!isRecord(raw.correctness) || typeof raw.correctness.ok !== 'boolean') {
      return { ok: false, reason: 'result correctness.ok is missing' }
    }
  } else if (raw.correctness != null && !isRecord(raw.correctness)) {
    return { ok: false, reason: 'result correctness.ok is missing' }
  }
  if (!isRecord(raw.performance)) return { ok: false, reason: 'result performance is missing' }
  if (typeof raw.summary !== 'string') return { ok: false, reason: 'result summary is missing' }
  const timing = positiveOrEmpty(raw.performance.kernelTimeUs, 'kernelTimeUs')
    ?? positiveOrEmpty(raw.performance.targetUs, 'targetUs')
  if (timing !== null) return { ok: false, reason: timing }
  if (isRecord(raw.runRecord) && raw.runRecord.durationMs != null) {
    const duration = raw.runRecord.durationMs
    if (typeof duration !== 'number' || !Number.isFinite(duration) || duration < 0) {
      return { ok: false, reason: 'durationMs must be a non-negative finite number' }
    }
  }
  const phaseViolation = passPhaseViolation(raw, expected)
  if (phaseViolation !== null) return { ok: false, reason: phaseViolation }
  const violation = contractViolation(raw)
  if (violation !== null) return { ok: false, reason: violation }
  const report = parseReport(raw)
  if (report.generationId !== generationId || report.summary.startsWith('malformed result:')) {
    return { ok: false, reason: report.summary || 'result failed admission' }
  }
  return { ok: true, report }
}

export function parseReport(raw: unknown): EvalReport {
  if (!isRecord(raw)) return malformedReport('unknown', 'not an object')
  const generationId = typeof raw.generationId === 'string' ? raw.generationId : 'unknown'
  if (typeof raw.status !== 'string' || !STATUSES.includes(raw.status as ResultStatus)) {
    return malformedReport(generationId, 'bad status')
  }
  const violation = contractViolation(raw)
  if (violation !== null) return malformedReport(generationId, violation)
  const compile = isRecord(raw.compile) ? raw.compile : {}
  const correctness = isRecord(raw.correctness) ? raw.correctness : {}
  const performance = isRecord(raw.performance) ? raw.performance : {}
  const runRecord = parseRunRecord(raw.runRecord)
  const summary = typeof raw.summary === 'string' ? raw.summary : ''
  return {
    generationId,
    status: raw.status as ResultStatus,
    compile: { ok: compile.ok === true, log: clipTail(typeof compile.log === 'string' ? compile.log : '', 20_000) },
    correctness: { ok: correctness.ok === true, maxRelativeError: numOrNull(correctness.maxRelativeError) },
    performance: { kernelTimeUs: numOrNull(performance.kernelTimeUs), targetUs: numOrNull(performance.targetUs) },
    analysis: parseAnalysis(raw.analysis),
    ...(runRecord === undefined ? {} : { runRecord }),
    summary: clipTail(summary, 4_000),
  }
}

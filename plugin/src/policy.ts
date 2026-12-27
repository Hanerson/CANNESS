import { diagnose, infrastructureFailure, invalidInputFailure } from './diagnostics.js'
export { infrastructureFailure, invalidInputFailure } from './diagnostics.js'
import type { EvalReport } from './report.js'
import type { OperatorSpec } from './spec.js'

export interface PolicyConfig {
  maxIterations: number
  maxCompileRetries: number
  negativeStreakLimit: number
  convergenceThreshold: number
  /**
   * Consecutive rounds without real gain that end the loop with a human
   * decision. Optional so an existing profile row keeps working.
   */
  stallRounds?: number
  /** Smallest relative improvement that still counts as progress (0.03 = 3%). */
  stallGain?: number
  /** Gap to target, as `achieved / target`, at which a stall is worth a human. */
  stallGap?: number
  /** Limit automatic prompts produced for one evaluation report. */
  maxSteerPerReport?: number
}

export function policyServiceName(workspace?: string): string {
  return `canness:policy:${workspace?.trim() ?? ''}`
}

/** How many recent kernel times the stall detector keeps. */
const RECENT_LIMIT = 6

/** Lifecycle of the workspace task. Historical states omit this and are active. */
export type TaskLifecycle = 'active' | 'completed'

export interface TaskCompletion {
  at: string
  by: string
  reason: string
}

/** Auditable ownership changes. Ordinary submissions are recorded in generation archives. */
export interface OwnershipAuditEntry {
  at: string
  action: 'completed' | 'takeover'
  generationId: string | null
  from: string | null
  to: string | null
  by: string | null
  reason: string
  /** Attestation from the person transferring a task after checking the remote host. */
  remoteVerification?: string
}

export interface TaskState {
  generationId: string | null
  spec: OperatorSpec | null
  validIterations: number
  compileRetries: number
  timeouts: number
  /**
   * Consecutive infrastructure reports.
   *
   * These reports do not spend an iteration, so without a ceiling a dead
   * device or a package the runner keeps calling infrastructure makes the
   * loop steer forever. Two stops it. A later non-infrastructure report
   * clears it.
   */
  infrastructureStreak?: number
  /**
   * Consecutive failures that never reached a remote report.
   *
   * Cleared when an evaluation actually connects. Two stops further attempts.
   */
  transportStreak?: number
  negativeStreak: number
  bestKernelTimeUs: number | null
  previousPassKernelTimeUs: number | null
  lastPassKernelTimeUs: number | null
  /**
   * Kernel times of the most recent valid iterations, oldest first.
   *
   * The negative streak answers "did it get worse than the best ever", which a
   * monotonically improving kernel never triggers — even while it sits three
   * times above an unreachable target. This window is what makes "stopped
   * improving" observable at all.
   */
  recentKernelTimeUs?: number[]
  /** The target a later spec replaced with a larger one, so a pass got cheaper. */
  targetRelaxedUs?: number | null
  /**
   * The session that owns this task.
   *
   * The loop used to drive every session in the profile: the state file is
   * shared and the listeners are global, so one session's `perf_fail` made a
   * session that never ran the operator report a retry 40 times. Only the
   * session recorded here is driven; a state file without an owner stays quiet
   * until some session claims it by evaluating.
   */
  ownerSessionId?: string | null
  /** A different session may claim a fresh task only after the owner explicitly completes this one. */
  taskStatus?: TaskLifecycle
  completion?: TaskCompletion | null
  /** Append-only ownership audit; retained when the same owner starts another generation of the task. */
  ownershipHistory?: OwnershipAuditEntry[]
  /** Monotonic revision for ownership transitions; absent in historical state files. */
  stateRevision?: number
  /**
   * One retry is owed for the newest report.
   *
   * Set when an evaluation writes a report and consumed by the loop before it
   * steers. Without it the loop steered at every turn end, including turns that
   * never touched the operator — which is how 232 prompts landed in 36 minutes.
   */
  pendingSteer?: boolean
  /** Automatic prompts issued for the current report, including pre-step notices. */
  steerCount?: number
  /** Unix milliseconds of the last automatic prompt. */
  lastSteerAt?: number
  /**
   * Delivery of the owed automatic prompt.
   *
   * `reserved` means a host call is in progress. A later process that still
   * sees it treats delivery as uncertain and does not send the prompt again.
   */
  steerDelivery?: 'owed' | 'reserved' | 'uncertain' | 'delivered'
  /** Identifies the in-progress delivery so a re-entered hook does not send twice. */
  steerReservationId?: string | null
  /**
   * Soft stop that survives an equivalent spec resubmit.
   *
   * The new generation has no report yet. Completion stays with the task,
   * not with the generation that happened to record it.
   */
  heldStop?: 'targetMet' | 'stalled' | 'converged' | null
  /** Endpoint, device and SoC the user confirmed for this task. */
  evaluationBinding?: { endpoint: string; device: string; hostFingerprint: string; soc: string } | null
  /** Fingerprint of the package most recently built for this generation. */
  packageHash?: string | null
  /** Fingerprint sent to the runner in the most recent evaluation. */
  lastEvaluatedHash?: string | null
  /** Path of the remote result for the most recent evaluation, if one was written. */
  lastResultsPath?: string | null
  /** One explicit retest may cross a soft stop per task budget window. */
  forcedRunsAfterStop?: number
  comparisonBasis?: string
  budgetWindowStartedAt?: string | null
  lastBlocked?: { reason: string; at: string; session: string | null; blockedBy?: string; tool?: string; budget?: import('./report.js').JsonValue } | null
  /** A built package whose remote evaluation can resume without regenerating. */
  pendingStage?: 'run_evaluation' | null
  requireSubmission?: boolean
  lastSubmission?: { status: string; reason?: string; sourceDir?: string; sourceHash?: string } | null
  lastReport: EvalReport | null
}

export type StopReason =
  | 'timeouts' | 'transport' | 'infrastructure' | 'compileRetries' | 'maxIterations' | 'negativeStreak' | 'converged' | 'targetMet' | 'stalled'

export function emptyState(): TaskState {
  return {
    generationId: null,
    spec: null,
    validIterations: 0,
    compileRetries: 0,
    timeouts: 0,
    infrastructureStreak: 0,
    transportStreak: 0,
    negativeStreak: 0,
    bestKernelTimeUs: null,
    previousPassKernelTimeUs: null,
    lastPassKernelTimeUs: null,
    recentKernelTimeUs: [],
    targetRelaxedUs: null,
    ownerSessionId: null,
    taskStatus: 'active',
    completion: null,
    ownershipHistory: [],
    stateRevision: 0,
    pendingSteer: false,
    steerCount: 0,
    lastSteerAt: 0,
    steerDelivery: 'owed',
    steerReservationId: null,
    heldStop: null,
    evaluationBinding: null,
    packageHash: null,
    lastEvaluatedHash: null,
    pendingStage: null,
    lastReport: null,
  }
}

/**
 * Whether this session is the one the task belongs to.
 *
 * A state file written before ownership existed has no owner, and guessing one
 * is what made the loop reach every session; those files stay quiet until a
 * session claims them by running an evaluation.
 * @param state - the stored fold.
 * @param sessionId - the session asking.
 * @returns true only for the recorded owner.
 */
export function ownsSession(state: TaskState, sessionId: string | undefined): boolean {
  const owner = state.ownerSessionId
  return owner != null && owner.length > 0 && owner === sessionId
}

/** Automatic optimization stays quiet after the first infrastructure or transport fault. */
export function optimizationPaused(state: TaskState): boolean {
  return infrastructureFailure(state.lastReport)
    || invalidInputFailure(state.lastReport)
    || (state.infrastructureStreak ?? 0) >= 1
    || (state.transportStreak ?? 0) >= 1
}

function recentTimes(value: unknown): number[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is number => typeof item === 'number' && Number.isFinite(item))
}

/** A stored counter that cannot be compared must not disable its ceiling. */
function nonNegative(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value
  if (value == null) return fallback
  return Number.POSITIVE_INFINITY
}

/** A policy knob that is not a finite number falls back; zero remains zero. */
function finiteBudget(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback
}

export function applyReport(state: TaskState, report: EvalReport, baselineHash?: string): TaskState {
  const next: TaskState = {
    ...state,
    validIterations: nonNegative(state.validIterations),
    compileRetries: nonNegative(state.compileRetries),
    timeouts: nonNegative(state.timeouts),
    negativeStreak: nonNegative(state.negativeStreak),
    infrastructureStreak: nonNegative(state.infrastructureStreak),
    transportStreak: 0,
    heldStop: null,
    lastReport: report,
  }
  if (invalidInputFailure(report)) {
    // A verified runner result clears the transport pause above.
    // invalid_input is not that result: keep the streak and any soft stop.
    const ceilings: PolicyConfig = {
      maxIterations: Number.MAX_SAFE_INTEGER,
      maxCompileRetries: Number.MAX_SAFE_INTEGER,
      negativeStreakLimit: Number.MAX_SAFE_INTEGER,
      convergenceThreshold: 0.05,
    }
    const previous = stopReason(state, ceilings)
    const held = previous === 'targetMet' || previous === 'stalled' || previous === 'converged'
      ? previous
      : state.heldStop ?? null
    return {
      ...next,
      transportStreak: nonNegative(state.transportStreak),
      infrastructureStreak: nonNegative(state.infrastructureStreak),
      heldStop: held,
    }
  }
  if (infrastructureFailure(report)) {
    next.infrastructureStreak = nonNegative(state.infrastructureStreak) + 1
    return next
  }
  next.infrastructureStreak = 0
  if (report.status === 'compile_fail') {
    next.compileRetries += 1
    return next
  }
  if (report.status === 'timeout') {
    next.timeouts += 1
    return next
  }
  next.validIterations += 1
  const us = report.performance.kernelTimeUs
  // Repeated measurements are observations, not new optimization candidates.
  // A protocol change starts a new window rather than comparing unlike samples.
  const repeated = state.packageHash != null && state.packageHash === state.lastEvaluatedHash
  const basis = (value: EvalReport | null) => {
    const params = value?.runRecord?.params
    return JSON.stringify([...(baselineHash ? [baselineHash] : []), value?.runRecord?.host, value?.runRecord?.toolchain,
      ...['runs', 'requestedRuns', 'samplingBasis', 'metricBasis', 'warmupRuns', 'device'].map(key => params?.[key] ?? null)])
  }
  const previousBasis = state.comparisonBasis ?? (state.lastReport == null ? null : basis(state.lastReport))
  const changedBasis = previousBasis !== null && previousBasis !== basis(report)
  if (us != null) next.comparisonBasis = basis(report)
  if (us != null && (repeated || changedBasis)) {
    if (changedBasis) {
      next.negativeStreak = 0
      next.recentKernelTimeUs = [us]
      next.previousPassKernelTimeUs = null
      next.lastPassKernelTimeUs = null
      next.bestKernelTimeUs = report.correctness.ok ? us : null
    }
    if (report.correctness.ok && (next.bestKernelTimeUs == null || us < next.bestKernelTimeUs)) next.bestKernelTimeUs = us
    return next
  }
  if (us != null) {
    next.recentKernelTimeUs = [...recentTimes(state.recentKernelTimeUs), us].slice(-RECENT_LIMIT)
  }
  if (report.status === 'pass') {
    next.negativeStreak = 0
    if (us != null) {
      next.previousPassKernelTimeUs = next.lastPassKernelTimeUs
      next.lastPassKernelTimeUs = us
      if (next.bestKernelTimeUs == null || us < next.bestKernelTimeUs) next.bestKernelTimeUs = us
    }
    return next
  }
  if (us != null && (next.bestKernelTimeUs == null || us < next.bestKernelTimeUs)) {
    next.bestKernelTimeUs = us
    next.negativeStreak = 0
  } else if (us != null) {
    // A consecutive regression compares adjacent candidates, not every
    // experiment against the all-time winner. Small variation is not a loss.
    const previous = state.lastReport?.performance.kernelTimeUs ?? state.bestKernelTimeUs
    next.negativeStreak = previous != null && us > previous * 1.03 ? state.negativeStreak + 1 : 0
  }
  return next
}

/** The gap to target, as a multiple, from the latest report. */
export function targetGap(state: TaskState): number | null {
  const us = state.lastReport?.performance?.kernelTimeUs
  const target = state.lastReport?.performance?.targetUs
  if (us == null || target == null || target <= 0) return null
  return us / target
}

/**
 * Whether the last few rounds stopped moving the number.
 *
 * Two conditions must hold together: the recent rounds gained less than the
 * configured fraction, and the result is still far enough from the target that
 * the remaining distance cannot come from another small tweak. Without the
 * second condition a genuinely converging kernel would be stopped early.
 * @param state - the fold after the last report.
 * @param config - policy knobs; the three stall fields default here.
 * @returns true when a human decision should replace another round.
 */
export function isStalled(state: TaskState, config: PolicyConfig): boolean {
  const rounds = finiteBudget(config.stallRounds ?? 2, 2)
  const gain = finiteBudget(config.stallGain ?? 0.03, 0.03)
  const gap = finiteBudget(config.stallGap ?? 1.5, 1.5)
  const recent = recentTimes(state.recentKernelTimeUs)
  if (rounds < 1 || recent.length < rounds + 1) return false
  const tail = recent.slice(-(rounds + 1))
  let quiet = 0
  for (let index = 1; index < tail.length; index += 1) {
    const previous = tail[index - 1] as number
    const current = tail[index] as number
    if (previous <= 0) return false
    // A regression is no progress either, so it counts toward the stall.
    if ((previous - current) / previous < gain) quiet += 1
  }
  if (quiet < rounds) return false
  const gapNow = targetGap(state)
  return gapNow !== null && gapNow >= gap
}

export function stopReason(state: TaskState, config: PolicyConfig): StopReason | null {
  if (nonNegative(state.timeouts) >= 2) return 'timeouts'
  if (nonNegative(state.transportStreak) >= 2) return 'transport'
  if (nonNegative(state.infrastructureStreak) >= 2) return 'infrastructure'
  if (nonNegative(state.compileRetries) >= finiteBudget(config.maxCompileRetries, 3)) return 'compileRetries'
  if (nonNegative(state.validIterations) >= finiteBudget(config.maxIterations, 10)) return 'maxIterations'
  if (nonNegative(state.negativeStreak) >= finiteBudget(config.negativeStreakLimit, 3)) return 'negativeStreak'
  if (isStalled(state, config)) return 'stalled'
  const prev = state.previousPassKernelTimeUs
  const last = state.lastPassKernelTimeUs
  const threshold = finiteBudget(config.convergenceThreshold, 0.05)
  if (prev != null && last != null && Number.isFinite(prev) && Number.isFinite(last)
    && Math.abs(prev - last) / Math.max(prev, 1) < threshold) {
    return 'converged'
  }
  const report = invalidInputFailure(state.lastReport) ? null : state.lastReport
  if (
    report?.status === 'pass'
    && report.correctness.ok === true
    && report.performance.kernelTimeUs != null
    && report.performance.targetUs != null
    && report.performance.kernelTimeUs <= report.performance.targetUs
    && (!state.requireSubmission || state.lastSubmission?.status === 'validated')
  ) return 'targetMet'
  if (report == null && (state.heldStop === 'targetMet' || state.heldStop === 'stalled' || state.heldStop === 'converged')) {
    return state.heldStop
  }
  return null
}

export function shouldSteer(state: TaskState, config: PolicyConfig): boolean {
  if (state.steerDelivery === 'uncertain' || state.steerDelivery === 'reserved') return false
  if (optimizationPaused(state)) return false
  const needsSubmission = state.requireSubmission && state.lastSubmission?.status !== 'validated'
  return state.lastReport != null && (state.lastReport.status !== 'pass' || needsSubmission === true)
    && stopReason(state, config) === null
}

/** Explicit remeasurement may override a heuristic, never a resource ceiling. */
export function canForceEvaluation(state: TaskState, config: PolicyConfig): boolean {
  const reason = stopReason(state, config)
  return reason !== null && ['negativeStreak', 'stalled', 'converged', 'targetMet'].includes(reason)
    && (state.forcedRunsAfterStop ?? 0) < 1
}

/** Lines a compiler emits that carry no decision, only context expansion. */
const NOISE = [
  /-Wignored-attributes/u,
  /note: expanded from macro/u,
  /^\s*#define\s/u,
  /^\s*\^~*\s*$/u,
  /^\s*\|/u,
  /^\s*\d+\s*\|\s/u,
]

/** A line worth keeping when the build succeeded: a real diagnostic or a marker. */
function isSignal(line: string): boolean {
  return /error|错误|failed|undefined reference|warning:|vector core exception|aivec error|aicore exception|GM address accessed by scalar exceeds/iu.test(line)
}

/**
 * Condense a compiler log for injection into the next turn.
 *
 * A successful build usually prints nothing but expanded warnings, and the
 * previous version pasted the first 2000 characters of exactly that on every
 * round — which both wasted context and, on a failing build, cut off the
 * `error:` lines at the end. Failures keep the tail (where the error is),
 * successes keep only genuinely new information plus a count.
 * @param log - the full compiler output.
 * @param ok - whether the build succeeded.
 * @returns a short digest, at most a few hundred characters.
 */
export function condenseCompileLog(log: string, ok: boolean): string {
  const lines = log.split(/\r?\n/u).map(line => line.trimEnd()).filter(line => line.trim().length > 0)
  if (lines.length === 0) return ok ? '(no output)' : '(empty log)'
  const signal: string[] = []
  let dropped = 0
  for (const line of lines) {
    const boilerplate = NOISE.some(pattern => pattern.test(line))
    // A successful build's remaining lines are diagnostics nobody acts on, so
    // only a failure keeps them; both cases collapse consecutive duplicates.
    if (boilerplate || (ok && !isSignal(line))) {
      dropped += 1
      continue
    }
    if (signal[signal.length - 1] !== line) signal.push(line)
  }
  // When nothing but boilerplate was left, the digest still has to show the
  // last few real lines (the build marker, the tail of the log) rather than the
  // macro expansions that were just filtered out.
  const shown = signal.length === 0
    ? lines.filter(line => !NOISE.some(pattern => pattern.test(line))).slice(-3)
    : signal.slice(-8)
  const body = shown.join('\n').slice(0, 700)
  const note = dropped > 0 ? `\n(${String(lines.length)} lines, ${String(dropped)} boilerplate)` : ''
  return `${body}${note}`
}

export function enhancementBlock(state: TaskState, config: PolicyConfig = {
  maxIterations: 10, maxCompileRetries: 3, negativeStreakLimit: 3, convergenceThreshold: 0.05,
}): string {
  const report = state.lastReport
  if (report == null) return ''
  const gap = targetGap(state)
  const recent = recentTimes(state.recentKernelTimeUs).slice(-3)
  const trend = recent.length >= 2
    ? `最近 ${String(recent.length)} 轮 kernel_time_us：${recent.map(value => value.toFixed(1)).join(' → ')}`
    : null
  const diagnosis = diagnose(report, state.requireSubmission ? state.lastSubmission?.status ?? 'not_exported' : undefined)
  return [
    `上次评测 ${report.status}（${report.generationId}）。`,
    `摘要：${report.summary}`,
    ...(state.lastSubmission && state.requireSubmission
      ? [`提交验收：${state.lastSubmission.status}${state.lastSubmission.reason ? ` · ${state.lastSubmission.reason}` : ''}`]
      : []),
    `编译日志：${condenseCompileLog(report.compile?.log ?? '', report.compile?.ok === true)}`,
    `maxRelativeError：${String(report.correctness?.maxRelativeError)}`,
    `kernel_time_us：${String(report.performance?.kernelTimeUs)}，目标 ${String(report.performance?.targetUs)}`
      + (gap === null ? '' : `（还差 ${gap.toFixed(2)} 倍）`),
    `性能分析：${report.analysis?.summary ?? '无'}`,
    ...(trend === null ? [] : [trend]),
    ...(state.targetRelaxedUs == null ? [] : [`注意：目标已从 ${String(state.targetRelaxedUs)}us 放宽，放宽后的通过不代表达标。`]),
    `有效迭代 ${String(state.validIterations)}（上限 ${String(config.maxIterations)}），编译重试 ${String(state.compileRetries)}，超时 ${String(state.timeouts)}，变差连续 ${String(state.negativeStreak)}。`,
    ...(diagnosis ? [`专项指引 [${diagnosis.skill ?? diagnosis.category}] ${diagnosis.steps}`] : []),
    ...((state.steerCount ?? 0) >= (config.maxSteerPerReport ?? 3)
      ? [`本次报告已自动提示 ${String(state.steerCount)} 次，暂停自动续轮。`] : []),
  ].join('\n')
}

import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join, posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import { admitLiveReport, malformedReport, stoppedReport, timeoutReport, type EvalReport, type JsonValue, type LivePhase } from './report.js'
import { applyReport, canForceEvaluation, stopReason, type PolicyConfig, type TaskState } from './policy.js'
import { bestEffortRemoteCleanup, firstLines, readWithinDeadline, shellQuote, waitForRemoteFile, type ExecResult, type RemoteHost } from './remote.js'
import { packageHash, requireFreshBuild } from './package-files.js'
import { EVALUATION_LEASE_FILE, retainCompletedAttempts, retentionEnabled } from './retention.js'

/** Where `runner.py` sits relative to the built module (`lib/eval-run.js`). */
const RUNNER_FROM_LIB = '../../remote/runner.py'
const RUNNER_FROM_SRC = '../remote/runner.py'

export interface RunInput {
  baselineHash?: string
  files: RemoteHost
  localPackageDir: string
  generationId: string
  inbox: string
  outbox: string
  timeoutMs: number
  intervalMs: number
  state: TaskState
  config: PolicyConfig
  setEnv?: string
  device?: string
  deviceLock?: string
  retainAttempts?: number
  force?: boolean
  compileOnly?: boolean
  accuracyOnly?: boolean
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  signal?: AbortSignal
  /** Per-run temporary-name source; tests pin it so command strings are stable. */
  token?: () => string
}

/**
 * Package-local runner, resolved against `lib/` first and then the `src/`
 * layout used by tests, mirroring how shipped files are located.
 */
export function runnerScriptFile(): string {
  const fromLib = new URL(RUNNER_FROM_LIB, import.meta.url)
  if (existsSync(fileURLToPath(fromLib))) return fileURLToPath(fromLib)
  return fileURLToPath(new URL(RUNNER_FROM_SRC, import.meta.url))
}

/**
 * The one shell line that starts the real runner.
 *
 * `python3` is preferred, `python` is the fallback. The command is bounded by
 * `timeout` when the host has it, so a hung msprof cannot hold the SSH channel
 * forever, and exit 124 stays distinguishable as a timeout rather than a
 * generic failure.
 */
export function runnerCommand(input: {
  runnerPath: string
  inbox: string
  outbox: string
  generationId: string
  timeoutSec: number
  setEnv?: string
  device?: string
  deviceLock?: string
  compileOnly?: boolean
  accuracyOnly?: boolean
  attemptLease?: 'formal' | 'probe'
}): string {
  const budgetSec = Math.max(1, Math.round(input.timeoutSec))
  // Give the runner time to terminate its subprocess and publish its report.
  const timeout = `if command -v timeout >/dev/null 2>&1; then TIMEOUT="timeout --kill-after=10s ${budgetSec + 10}s"; else TIMEOUT=""; fi; `
  // Keep the directory lock across both the runner and its outer timeout.
  const lease = input.attemptLease ? 'if [ -d /proc/self/fd ] && command -v flock >/dev/null 2>&1; then '
    + `exec 9<${shellQuote(input.inbox)} || exit 1; flock -n 9 || exit 1; `
    + `(set -C; printf '%s\\n' ${shellQuote(input.attemptLease)} > /proc/self/fd/9/${EVALUATION_LEASE_FILE}) || exit 1; fi; ` : ''
  return `${findPython}${timeout}${lease}$TIMEOUT "$PY" ${shellQuote(input.runnerPath)}`
    + ` --inbox ${shellQuote(input.inbox)} --outbox ${shellQuote(input.outbox)}`
    + ` --generation ${shellQuote(input.generationId)} --once --budget-sec ${budgetSec}`
    + (input.setEnv ? ` --set-env ${shellQuote(input.setEnv)}` : '')
    + deviceFlags(input)
    + (input.compileOnly ? ' --compile-only' : '')
    + (input.accuracyOnly ? ' --accuracy-only' : '')
}

const findPython = 'PY=$(command -v python3 || command -v python) || { echo "python3 not found on remote" >&2; exit 127; }; '

function deviceFlags(input: { device?: string; deviceLock?: string }): string {
  return (input.device ? ` --device ${shellQuote(input.device)}` : '')
    + (input.deviceLock ? ` --lock ${shellQuote(input.deviceLock)}` : '')
}

/** Run the runner's toolchain check from stdin, without creating remote files. */
export async function preflightToolchain(files: RemoteHost, setEnv: string, device?: string, deviceLock?: string): Promise<JsonValue> {
  const script = readFileSync(runnerScriptFile()).toString('base64')
  const result = await files.exec(`${findPython}printf %s ${shellQuote(script)} | base64 -d | "$PY" - --preflight`
    + (setEnv ? ` --set-env ${shellQuote(setEnv)}` : '') + deviceFlags({ device, deviceLock }))
  if (result.code !== 0) {
    throw new Error(firstLines(result.stderr, 4) || `CANN toolchain probe exited with code ${result.code}`)
  }
  let facts: JsonValue
  try {
    facts = JSON.parse(result.stdout.trim().split(/\r?\n/u).at(-1) ?? '') as JsonValue
  } catch {
    throw new Error('CANN toolchain probe returned malformed data')
  }
  if (facts === null || typeof facts !== 'object' || Array.isArray(facts) || typeof facts.ready !== 'boolean') {
    throw new Error('CANN toolchain probe returned malformed data')
  }
  return facts
}

function runnerFailedReport(generationId: string, detail: string): EvalReport {
  return {
    generationId,
    status: 'error',
    compile: { ok: false, log: '' },
    correctness: { ok: false, maxRelativeError: null },
    performance: { kernelTimeUs: null, targetUs: null },
    analysis: null,
    summary: `remote runner failed: ${detail}`,
  }
}

function cancelledReport(generationId: string): EvalReport {
  return {
    generationId,
    status: 'error',
    compile: { ok: false, log: '' },
    correctness: { ok: false, maxRelativeError: null },
    performance: { kernelTimeUs: null, targetUs: null },
    analysis: null,
    summary: 'cancelled',
  }
}

/**
 * Upload one package, execute the real remote runner, and parse its report.
 *
 * Each attempt gets its own remote input and output directories. Keep its
 * logical generation ID unchanged so runner reports still identify the package.
 */
export async function runEvaluation(input: RunInput): Promise<{
  report: EvalReport
  state: TaskState
  resultWritten: boolean
  resultsPath?: string
  /** The package on disk is invalid. This is not a connection failure. */
  localFault?: boolean
  /** The live result failed admission and did not change the formal budget. */
  admissionFault?: boolean
  /** The caller cancelled before a verified result existed. */
  cancelled?: boolean
}> {
  requireFreshBuild()
  if (input.signal?.aborted) {
    return { report: cancelledReport(input.generationId), state: input.state, resultWritten: false, cancelled: true }
  }
  const reason = stopReason(input.state, input.config)
  const diagnostic = input.compileOnly || input.accuracyOnly
  if (reason && !diagnostic && !(input.force && canForceEvaluation(input.state, input.config))) {
    return { report: stoppedReport(input.generationId, reason), state: input.state, resultWritten: false }
  }
  const fold = (report: EvalReport): TaskState => diagnostic ? input.state
    : { ...applyReport({ ...input.state, packageHash: input.state.packageHash ?? packageHash(input.localPackageDir) }, report, input.baselineHash),
        forcedRunsAfterStop: (input.state.forcedRunsAfterStop ?? 0) + (reason && input.force ? 1 : 0) }
  const manifestPath = join(input.localPackageDir, 'manifest.json')
  const generation = input.compileOnly ? `${input.generationId}-compile-${randomUUID().slice(0, 8)}` : input.generationId
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(generation)) {
    throw new Error(`unsafe evaluation generation id: ${generation}`)
  }
  const baseDir = posix.dirname(posix.normalize(input.inbox))
  const token = input.token?.() ?? randomUUID()
  if (!/^[A-Za-z0-9_-]+$/u.test(token)) throw new Error('unsafe evaluation attempt token')
  const runnerPath = posix.join(baseDir, `runner-${token}.py`)
  const attempt = posix.join(generation, `attempt-${token}`)
  const inbox = input.compileOnly ? input.inbox : posix.join(input.inbox, attempt)
  const outbox = input.compileOnly ? input.outbox : posix.join(input.outbox, attempt)
  const resultPath = posix.join(outbox, generation, 'results.json')
  const managed = !input.compileOnly && retentionEnabled(input.retainAttempts)
  let started: ExecResult | undefined
  let verifiedReport = false
  let keepPackage = false
  let summary = ''
  let localFault = false
  let runnerInstalled = false
  const recordForRetention = (report: EvalReport, verified: boolean) => {
    verifiedReport = verified
    keepPackage = verified && report.status === 'pass' && !diagnostic
    summary = report.summary
  }

  try {
    if (!input.compileOnly && existsSync(manifestPath)) {
      let manifest: { packageHash?: string }
      try {
        manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { packageHash?: string }
      } catch (error) {
        localFault = true
        throw new Error(`malformed local manifest.json: ${error instanceof Error ? error.message : 'unknown'}`)
      }
      const actual = packageHash(input.localPackageDir)
      if (manifest.packageHash && manifest.packageHash !== actual) {
        localFault = true
        throw new Error(`package changed after build_test_package: manifest=${manifest.packageHash}, `
          + `actual=${actual}; rebuild or repair before upload`)
      }
    }
    if (input.signal?.aborted) {
      return { report: cancelledReport(input.generationId), state: input.state, resultWritten: false, cancelled: true }
    }
    await input.files.uploadDir(input.localPackageDir, posix.join(inbox, generation))
    await input.files.put(runnerScriptFile(), runnerPath)
    runnerInstalled = true
    if (input.signal?.aborted) {
      return { report: cancelledReport(input.generationId), state: input.state, resultWritten: false, cancelled: true }
    }
    started = await input.files.exec(runnerCommand({
      runnerPath,
      inbox,
      outbox,
      generationId: generation,
      timeoutSec: Math.round(input.timeoutMs / 1000),
      setEnv: input.setEnv,
      device: input.device,
      deviceLock: input.deviceLock,
      compileOnly: input.compileOnly,
      accuracyOnly: input.accuracyOnly,
      attemptLease: managed ? (input.accuracyOnly ? 'probe' : 'formal') : undefined,
    }), input.signal)
    if (started.exitConfirmed === false && input.signal?.aborted) {
      const report = cancelledReport(input.generationId)
      recordForRetention(report, false)
      return { report, state: input.state, resultWritten: false, cancelled: true }
    }
    const phase: LivePhase = input.compileOnly ? 'compile-only' : input.accuracyOnly ? 'accuracy-only' : 'evaluation'
    const clock = input.now ?? (() => performance.now())
    const deadline = clock() + input.timeoutMs
    const readResult = () => readWithinDeadline(
      () => input.files.readFile(resultPath),
      { deadline, now: clock, signal: input.signal },
    )
    const admitWritten = async (bytes: Uint8Array | null) => {
      if (bytes === null) return null
      let raw: unknown
      try {
        raw = JSON.parse(Buffer.from(bytes).toString('utf8'))
      } catch {
        return null
      }
      const admitted = admitLiveReport(raw, generation, phase)
      return admitted.ok ? admitted.report : null
    }
    if (started.code === 124) {
      try {
        const admitted = await admitWritten(await readResult())
        if (admitted) {
          recordForRetention(admitted, true)
          return { report: admitted, state: fold(admitted), resultWritten: true, resultsPath: resultPath }
        }
      } catch (error) {
        // Cancel is not a timeout and must not fold one. A missing or unreadable
        // report still leaves the runner's 124 authoritative.
        if (input.signal?.aborted || (error instanceof Error && error.message === 'cancelled')) throw error
      }
      const report = timeoutReport(input.generationId, Math.round(input.timeoutMs / 1000))
      recordForRetention(report, false)
      return { report, state: fold(report), resultWritten: false }
    }
    const early = await readResult()
    if (early === null && started.code !== 0) {
      const detail = firstLines(started.stderr, 20) || firstLines(started.stdout, 20) || `exit ${started.code}`
      const report = runnerFailedReport(input.generationId, detail)
      recordForRetention(report, false)
      return { report, state: fold(report), resultWritten: false }
    }
    const body = early ?? await waitForRemoteFile(input.files, resultPath, {
      timeoutMs: input.timeoutMs,
      intervalMs: input.intervalMs,
      now: clock,
      deadline,
      sleep: input.sleep,
      signal: input.signal,
    })
    let raw: unknown
    try {
      raw = JSON.parse(Buffer.from(body).toString('utf8'))
    } catch (error) {
      const report = malformedReport(input.generationId, error instanceof Error ? error.message : 'invalid JSON')
      recordForRetention(report, false)
      return { report, state: input.state, resultWritten: false, admissionFault: true }
    }
    const admitted = admitLiveReport(raw, generation, phase)
    if (!admitted.ok) {
      const report = malformedReport(input.generationId, admitted.reason)
      recordForRetention(report, false)
      return { report, state: input.state, resultWritten: false, admissionFault: true }
    }
    recordForRetention(admitted.report, true)
    return { report: admitted.report, state: fold(admitted.report), resultWritten: true, resultsPath: resultPath }
  } catch (error) {
    if (input.signal?.aborted || (error instanceof Error && error.message === 'cancelled')) {
      const report = cancelledReport(input.generationId)
      recordForRetention(report, false)
      return { report, state: input.state, resultWritten: false, cancelled: true }
    }
    const report = error instanceof Error && error.message === 'timeout'
      ? timeoutReport(input.generationId, Math.round(input.timeoutMs / 1000))
      : malformedReport(input.generationId, error instanceof Error ? error.message : 'unknown')
    recordForRetention(report, false)
    const timedOut = error instanceof Error && error.message === 'timeout'
    return {
      report,
      state: timedOut ? fold(report) : input.state,
      resultWritten: false,
      ...(localFault ? { localFault: true } : {}),
    }
  } finally {
    const limit = AbortSignal.timeout(1_000)
    const cleanupSignal = input.signal === undefined ? limit : AbortSignal.any([limit, input.signal])
    if (runnerInstalled && started?.exitConfirmed !== false) {
      await bestEffortRemoteCleanup(() => input.files.removeFile(runnerPath), cleanupSignal)
    }
    if (managed) {
      const discardCurrent = started !== undefined && started.exitConfirmed !== false && started.outputExceeded !== true && !keepPackage
      const diagnostics = discardCurrent
        ? (verifiedReport ? started?.stderr : [started?.stderr, started?.stdout].filter(Boolean).join('\n') || summary)
        : undefined
      await bestEffortRemoteCleanup(() => retainCompletedAttempts(input.files, 'eval', {
        inbox: input.inbox, outbox: input.outbox, generation, current: `attempt-${token}`, discardCurrent, diagnostics,
      }, input.retainAttempts, cleanupSignal), cleanupSignal)
    }
  }
}

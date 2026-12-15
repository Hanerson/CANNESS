import { expect, test } from 'vitest'
import { diagnose } from '../src/diagnostics.ts'
import { malformedReport, parseReport, timeoutReport, type EvalReport } from '../src/report.ts'
import {
  applyReport, canForceEvaluation, condenseCompileLog, emptyState, enhancementBlock, isStalled, shouldSteer, stopReason,
  type PolicyConfig,
} from '../src/policy.ts'

const config: PolicyConfig = {
  maxIterations: 10,
  maxCompileRetries: 3,
  negativeStreakLimit: 3,
  convergenceThreshold: 0.05,
  stallRounds: 2,
  stallGain: 0.03,
  stallGap: 1.5,
}

function report(over: Partial<EvalReport>): EvalReport {
  return {
    generationId: 'gen-0123abcd',
    status: 'pass',
    compile: { ok: true, log: '' },
    correctness: { ok: true, maxRelativeError: 0 },
    performance: { kernelTimeUs: 100, targetUs: 150 },
    analysis: null,
    summary: 'ok',
    ...over,
  }
}

test.each([
  [{ nonfiniteMismatches: 2, badCount: 2, total: 2 }, 'NaN'],
  [{ badCount: 8, total: 8 }, '全部元素'],
  [{ badCount: -1 }, 'golden.h'],
  [{}, '首个异常位置'],
] as const)('precision guidance follows runner evidence %o', (params, expected) => {
  const lastReport = report({ status: 'accuracy_fail', runRecord: {
    timestamp: '', host: '', params, durationMs: 1, toolchain: '',
  } })
  const block = enhancementBlock({ ...emptyState(), lastReport, requireSubmission: true })
  expect(block).toContain('ascendc-precision-debug')
  expect(block).toContain(expected)
  expect(block).not.toContain('submission-debug')
})

test.each([
  ['compile_fail', 'undefined reference to canness_kernel', 'GM_ADDR'],
  ['accuracy_fail', 'golden validation failed: shape', 'golden.h'],
  ['timeout', 'msprof timed out after 20s', '采集超时'],
  ['error', 'run_once.sh did not print a CANNESS_RESULT line', '测试协议'],
  ['perf_fail', 'slow', '算法或数据切分'],
] as const)('selects a targeted procedure for %s %s', (status, summary, expected) => {
  const value = report({ status, summary, compile: { ok: status !== 'compile_fail', log: summary },
    performance: { kernelTimeUs: 300, targetUs: 150 } })
  expect(diagnose(value)?.steps).toContain(expected)
})

test('diagnosis preserves task gates and clean passes', () => {
  for (const blockedBy of ['transport', 'validation', 'ownership', 'policy'] as const) {
    expect(diagnose(report({ status: 'error', blockedBy }))).toMatchObject({ category: blockedBy, skill: null })
  }
  for (const failureKind of ['infrastructure', 'device_unavailable', 'invalid_input']) {
    const lastReport = report({ status: 'error', runRecord: {
      timestamp: '', host: '', params: { failureKind }, durationMs: 1, toolchain: '',
    } })
    expect(diagnose(lastReport)?.skill).toBeNull()
    expect(shouldSteer({ ...emptyState(), lastReport }, config)).toBe(false)
  }
  expect(diagnose(report({}), 'validated')).toBeUndefined()
  expect(diagnose(report({}), 'failed')?.skill).toBe('submission-debug')
  expect(diagnose(report({ status: 'compile_fail' }))?.steps).not.toContain('GM_ADDR')
})

test('compile failure does not spend a valid iteration', () => {
  const next = applyReport(emptyState(), report({ status: 'compile_fail', summary: 'cmake' }))
  expect(next.validIterations).toBe(0)
  expect(next.compileRetries).toBe(1)
  expect(shouldSteer(next, config)).toBe(true)
})

test('third compile failure stops without steering', () => {
  let state = emptyState()
  for (let i = 0; i < 3; i++) state = applyReport(state, report({ status: 'compile_fail' }))
  expect(stopReason(state, config)).toBe('compileRetries')
  expect(shouldSteer(state, config)).toBe(false)
})

test('two timeouts stop', () => {
  let state = applyReport(emptyState(), timeoutReport('gen-0123abcd', 1800))
  expect(state.validIterations).toBe(0)
  state = applyReport(state, timeoutReport('gen-0123abcd', 1800))
  expect(stopReason(state, config)).toBe('timeouts')
})

function infrastructure(over: Partial<EvalReport> = {}): EvalReport {
  return report({
    status: 'error',
    runRecord: {
      timestamp: '2026-11-30T00:00:00Z', host: 'fixture', toolchain: 'fixture', durationMs: 1,
      params: { failureKind: 'infrastructure' },
    },
    ...over,
  })
}

test('typed infrastructure errors do not spend an iteration or a timeout', () => {
  const initial = emptyState()
  expect(applyReport(initial, infrastructure())).toMatchObject({ validIterations: 0, timeouts: 0, compileRetries: 0, infrastructureStreak: 1 })
  expect(applyReport(initial, report({ status: 'error' })).validIterations).toBe(1)
})

test('the first infrastructure failure pauses continuation and the second cannot be forced', () => {
  let state = applyReport(emptyState(), infrastructure())
  expect(stopReason(state, config)).toBeNull()
  expect(shouldSteer(state, config)).toBe(false)
  state = applyReport(state, infrastructure())
  expect(state.infrastructureStreak).toBe(2)
  expect(stopReason(state, config)).toBe('infrastructure')
  expect(shouldSteer(state, config)).toBe(false)
  expect(canForceEvaluation(state, config)).toBe(false)
})

test('a later compile failure clears the infrastructure streak', () => {
  const once = applyReport(emptyState(), infrastructure())
  const next = applyReport(once, report({ status: 'compile_fail' }))
  expect(next.infrastructureStreak).toBe(0)
  expect(next.compileRetries).toBe(1)
  expect(shouldSteer(next, config)).toBe(true)
})

test('a measured pass that failed correctness is not a pass', () => {
  const parsed = parseReport({
    status: 'pass',
    generationId: 'gen-1',
    performance: { kernelTimeUs: 1, targetUs: 10 },
    correctness: { ok: false, maxRelativeError: 1 },
  })
  expect(parsed.status).toBe('error')
  expect(parsed.summary).toContain('correctness.ok')
  const folded = applyReport(emptyState(), parsed)
  expect(stopReason(folded, config)).toBeNull()
  expect(shouldSteer(folded, config)).toBe(true)
})

test('an empty pass without a kernel time stays a pass for older results', () => {
  expect(parseReport({ status: 'pass', summary: 'ok' }).status).toBe('pass')
  expect(parseReport(null).status).toBe('error')
  expect(parseReport('').status).toBe('error')
  expect(parseReport([]).status).toBe('error')
})

test('a corrupt kernel-time window does not throw', () => {
  const state = {
    ...emptyState(),
    recentKernelTimeUs: 'nope' as unknown as number[],
    lastReport: report({ status: 'perf_fail' }),
  }
  expect(() => stopReason(state, config)).not.toThrow()
  expect(() => enhancementBlock(state, config)).not.toThrow()
})

test('a non-finite iteration counter fails closed', () => {
  expect(stopReason({ ...emptyState(), validIterations: Number.NaN }, config)).toBe('maxIterations')
  expect(stopReason({ ...emptyState(), transportStreak: 2 }, config)).toBe('transport')
  expect(shouldSteer({ ...emptyState(), transportStreak: 2, pendingSteer: true, lastReport: report({ status: 'error' }) }, config)).toBe(false)
})

test('a non-finite budget does not disable the iteration ceiling', () => {
  const state = applyReport(emptyState(), report({ status: 'accuracy_fail' }))
  expect(stopReason(state, { ...config, maxIterations: Number.NaN })).toBeNull()
  const spent = { ...state, validIterations: 10 }
  expect(stopReason(spent, { ...config, maxIterations: Number.NaN })).toBe('maxIterations')
})

test('a passing kernel at or under target stops as targetMet', () => {
  const state = applyReport(emptyState(), report({ status: 'pass' }))
  expect(state.validIterations).toBe(1)
  expect(stopReason(state, config)).toBe('targetMet')
  expect(shouldSteer(state, config)).toBe(false)
})

test('two close passes converge', () => {
  const first = applyReport(emptyState(), report({
    status: 'pass',
    performance: { kernelTimeUs: 200, targetUs: 150 },
  }))
  expect(stopReason(first, config)).toBeNull()
  const second = applyReport(first, report({
    status: 'pass',
    performance: { kernelTimeUs: 198, targetUs: 150 },
  }))
  expect(stopReason(second, config)).toBe('converged')
})

test('worse kernel times build a negative streak', () => {
  let state = emptyState()
  for (const us of [100, 110, 120]) {
    state = applyReport(state, report({
      status: 'perf_fail',
      performance: { kernelTimeUs: us, targetUs: 150 },
    }))
  }
  expect(state.negativeStreak).toBe(2)
  expect(state.bestKernelTimeUs).toBe(100)
})

test('malformed remote json becomes an error report', () => {
  const parsed = parseReport({ status: 'shipped' })
  expect(parsed.status).toBe('error')
  expect(malformedReport('gen-1', 'no').status).toBe('error')
})

test('keeps an msprof-shaped analysis and drops a bad one', () => {
  const parsed = parseReport({
    generationId: 'gen-1',
    status: 'pass',
    analysis: {
      source: 'msprof',
      bottleneck: 'memory',
      summary: 'aic_mte2_ratio 0.71',
      op: {
        opName: 'Add',
        opType: 'Add',
        taskType: 'AI_CORE',
        taskDurationUs: 150,
        taskWaitTimeUs: 2,
        blockDim: 8,
        aicoreTimeUs: 140,
        aicMacRatio: 0.12,
        aicMte2Ratio: 0.71,
        aicScalarRatio: 0.09,
        cubeUtilizationPct: 18.4,
      },
    },
  })
  expect(parsed.analysis?.bottleneck).toBe('memory')
  expect(parsed.analysis?.op?.aicMte2Ratio).toBe(0.71)
  expect(parseReport({ status: 'pass', analysis: { source: 'nope' } }).analysis).toBeNull()
})

test('enthancement names the status and does not steer before any report', () => {
  expect(shouldSteer(emptyState(), config)).toBe(false)
  const state = applyReport(emptyState(), report({ status: 'accuracy_fail', summary: 'err 0.2' }))
  expect(enhancementBlock(state)).toContain('accuracy_fail')
  expect(enhancementBlock(state)).toContain('err 0.2')
  expect(enhancementBlock(state)).toContain('性能分析：无')
  const analyzed = applyReport(emptyState(), report({
    status: 'perf_fail',
    analysis: {
      source: 'msprof',
      bottleneck: 'memory',
      summary: 'aic_mte2_ratio 0.71',
      op: null,
    },
  }))
  expect(enhancementBlock(analyzed)).toContain('aic_mte2_ratio 0.71')
  expect(enhancementBlock(analyzed)).not.toContain('Task Duration')
})

/** Feed the observed ArgMax series and return the fold. */
function series(values: number[], targetUs: number, status: EvalReport['status'] = 'perf_fail') {
  let state = emptyState()
  for (const us of values) {
    state = applyReport(state, report({ status, performance: { kernelTimeUs: us, targetUs } }))
  }
  return state
}

test('rounds that barely move the number stop as stalled', () => {
  // 0.3% per round against a target 2.9x away: the old policy saw "improved"
  // every time, so the negative streak stayed 0 and nothing could stop it.
  const state = series([350, 349, 348], 120)
  expect(state.negativeStreak).toBe(0)
  expect(isStalled(state, config)).toBe(true)
  expect(stopReason(state, config)).toBe('stalled')
  expect(shouldSteer(state, config)).toBe(false)
})

test('a fast-improving series far from target keeps going', () => {
  // The observed ArgMax run gained ~6% per round; that is real progress, so the
  // stall rule must not fire — the iteration budget is what bounds it.
  const state = series([398, 374, 350], 120)
  expect(isStalled(state, config)).toBe(false)
})

test('observed ArgMax series keeps improving until the final small-gain window', () => {
  const observed = series([782, 781, 668, 398, 374, 350], 120)
  expect(stopReason(observed, config)).toBeNull()
  const plateau = series([782, 781, 668, 398, 374, 350, 349, 348], 120)
  expect(stopReason(plateau, config)).toBe('stalled')
  expect(shouldSteer(plateau, config)).toBe(false)
})

test('an identical repeated result also counts as no progress', () => {
  const state = series([350, 350, 350], 120)
  expect(isStalled(state, config)).toBe(true)
})

test('near-target progress is not mistaken for a stall', () => {
  // Two rounds inside one and a half times the target: another tweak may
  // still land it, so the loop keeps going.
  const state = series([140, 139, 138], 120)
  expect(isStalled(state, config)).toBe(false)
  expect(shouldSteer(state, config)).toBe(true)
})

test('a single bad round is not a stall', () => {
  const state = series([350, 349], 120)
  expect(isStalled(state, config)).toBe(false)
})

test('the injection block reports the gap, the trend, and stops asking for a tweak', () => {
  const state = series([398, 374, 350], 120)
  const block = enhancementBlock(state, config)
  expect(block).toContain('还差')
  expect(block).toContain('倍')
  expect(block).toContain('374.0 → 350.0')
  // At three times the target a small tweak is not the advice any more.
  expect(block).not.toContain('请修改四层代码')
})

test('a relaxed target is called out instead of credited as a pass', () => {
  const state = applyReport({ ...emptyState(), targetRelaxedUs: 120 }, report({
    status: 'perf_fail',
    performance: { kernelTimeUs: 350, targetUs: 400 },
  }))
  expect(enhancementBlock(state, config)).toContain('目标已从 120us 放宽')
})

test('compile log condensation drops warning boilerplate', () => {
  const log = [
    'build.sh: built /tmp/x',
    "main.cpp:224:61: warning: 'cce_global' attribute ignored when parsing type [-Wignored-attributes]",
    '/opt/cann/aarch64-linux/tikcpp/tikcfw/impl/utils/kernel_utils_macros.h:23:17: note: expanded from macro GM_ADDR',
    '#define GM_ADDR __gm__ uint8_t*',
    '                              ^~~~~~~~~~',
    "main.cpp:224:84: warning: 'cce_global' attribute ignored when parsing type [-Wignored-attributes]",
  ].join('\n')
  const condensed = condenseCompileLog(log, true)
  expect(condensed).toContain('built /tmp/x')
  expect(condensed).not.toContain('expanded from macro')
  expect(condensed).not.toContain('#define GM_ADDR')
  expect(condensed.length).toBeLessThan(log.length)
})

test('a failing build keeps its error lines rather than its first 2000 characters', () => {
  const filler = Array.from({ length: 60 }, (_, index) => `noise line ${String(index)}`).join('\n')
  const log = `${filler}\nmain.cpp:9:3: error: use of undeclared identifier 'foo'`
  const condensed = condenseCompileLog(log, false)
  expect(condensed).toContain("error: use of undeclared identifier 'foo'")
})

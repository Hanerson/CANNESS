import { createHash } from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { expect, test } from 'vitest'
import { apply as applyGenerator } from '../src/generator.ts'
import { apply as applyLoop } from '../src/loop.ts'
import { apply as applyEval } from '../src/eval.ts'
import { collectStartupHealth, peerSatisfies } from '../src/health.ts'
import { applyReport, emptyState, shouldSteer, stopReason, type PolicyConfig, type TaskState } from '../src/policy.ts'
import { admitLiveReport, parseReport, type EvalReport } from '../src/report.ts'
import { MemoryRemote, waitForRemoteFile } from '../src/remote.ts'
import { runEvaluation } from '../src/eval-run.ts'
import { packageHash } from '../src/package-files.ts'
import { loadState, readPersistedState, saveState, StateReadError } from '../src/state-file.ts'
import { STREAM_BYTE_CAP } from '../src/ssh2-transport.ts'
import { acquireWorkspace } from '../src/workspace-lock.ts'

const policy: PolicyConfig = {
  maxIterations: 10,
  maxCompileRetries: 3,
  negativeStreakLimit: 3,
  convergenceThreshold: 0.05,
}

function report(status: EvalReport['status'], failureKind?: string): EvalReport {
  return {
    generationId: 'gen-0123abcd',
    status,
    compile: { ok: status !== 'compile_fail' && status !== 'error', log: '' },
    correctness: { ok: status === 'pass' || status === 'perf_fail', maxRelativeError: 0 },
    performance: { kernelTimeUs: status === 'error' ? null : 10, targetUs: 50 },
    analysis: null,
    summary: status,
    ...(failureKind === undefined ? {} : {
      runRecord: {
        timestamp: '2026-12-01T00:00:00Z', host: 'fixture', toolchain: 'fixture', durationMs: 1,
        params: { failureKind },
      },
    }),
  }
}

function workspaceDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

test('a legal old state loads without being rewritten', () => {
  const dir = workspaceDir('canness-v1-state-')
  const path = join(dir, '.canness', 'state.json')
  mkdirSync(join(dir, '.canness'))
  const body = JSON.stringify({ generationId: 'gen-old', validIterations: 2 })
  writeFileSync(path, body)
  const read = readPersistedState(path)
  expect(read.kind).toBe('ok')
  if (read.kind === 'ok') expect(read.state.validIterations).toBe(2)
  expect(readFileSync(path, 'utf8')).toBe(body)
  expect(existsAfter(path)).toBe(true)
})

function existsAfter(path: string): boolean {
  return readFileSync(path, 'utf8').length > 0
}

test('missing, unreadable, and illegal state do not become an empty budget', () => {
  const dir = workspaceDir('canness-v1-read-')
  const missing = join(dir, '.canness', 'state.json')
  expect(readPersistedState(missing).kind).toBe('missing')
  expect(loadState(missing).generationId).toBeNull()
  expect(() => readFileSync(missing)).toThrow()

  mkdirSync(join(dir, '.canness'))
  expect(readPersistedState(join(dir, '.canness')).kind).toBe('unavailable')

  const path = join(dir, '.canness', 'state.json')
  writeFileSync(path, '{')
  expect(readPersistedState(path).kind).toBe('corrupt')
  expect(() => loadState(path)).toThrow(StateReadError)

  const illegal = JSON.stringify({ requireSubmission: true, lastReport: { status: 'pass' }, validIterations: null })
  writeFileSync(path, illegal)
  expect(readPersistedState(path).kind).toBe('corrupt')
  expect(readFileSync(path, 'utf8')).toBe(illegal)
})

test('corrupt state does not throw from either loop hook', async () => {
  const dir = workspaceDir('canness-v1-hook-')
  mkdirSync(join(dir, '.canness'))
  const path = join(dir, '.canness', 'state.json')
  const illegal = JSON.stringify({ requireSubmission: true, lastReport: { status: 'pass' } })
  writeFileSync(path, illegal)
  const listeners: { event: string; fn: Function }[] = []
  applyLoop({
    tools: { register() {} },
    on(event: string, fn: Function) { listeners.push({ event, fn }) },
  } as never, { workspace: dir, ...policy })
  const stopping = listeners.find(item => item.event === 'agent/turn-stopping')!
  const pre = listeners.find(item => item.event === 'agent/pre-step')!
  expect(() => stopping.fn({ agent: { session: { id: 'a' }, steer() { throw new Error('should not steer') } } })).not.toThrow()
  await expect(pre.fn({ agent: { session: { id: 'a' } } }, async () => ({ kind: 'enter', messages: [] })))
    .resolves.toMatchObject({ kind: 'enter', messages: [] })
  expect(readFileSync(path, 'utf8')).toBe(illegal)
})

test('a failed steer keeps the debt and a crash reservation is not sent again', () => {
  const dir = workspaceDir('canness-v1-steer-')
  const path = join(dir, '.canness', 'state.json')
  const listeners: { event: string; fn: Function }[] = []
  const warnings: string[] = []
  applyLoop({
    tools: { register() {} },
    on(event: string, fn: Function) { listeners.push({ event, fn }) },
    logger: () => ({ warn: (message: string) => warnings.push(message) }),
  } as never, { workspace: dir, ...policy, minSteerIntervalMs: 0 })
  const stopping = listeners.find(item => item.event === 'agent/turn-stopping')!
  const owed: TaskState = {
    ...emptyState(), ownerSessionId: 'session-a', pendingSteer: true, lastReport: report('perf_fail'),
  }
  saveState(path, owed)
  expect(() => stopping.fn({ agent: { session: { id: 'session-a' }, steer() { throw new Error('queue full') } } })).not.toThrow()
  expect(loadState(path)).toMatchObject({ pendingSteer: true, steerDelivery: 'owed', steerReservationId: null })
  expect(warnings.some(line => line.includes('待办仍可重试'))).toBe(true)

  saveState(path, { ...owed, steerDelivery: 'reserved', steerReservationId: 'left-over' })
  let steered = 0
  stopping.fn({ agent: { session: { id: 'session-a' }, steer() { steered += 1 } } })
  expect(steered).toBe(0)
  expect(loadState(path).steerDelivery).toBe('uncertain')
  stopping.fn({ agent: { session: { id: 'session-a' }, steer() { steered += 1 } } })
  expect(steered).toBe(0)
})

test('the first device, toolchain, or disconnect event does not continue automatically', () => {
  const device = applyReport(emptyState(), report('error', 'device_unavailable'))
  const toolchain = applyReport(emptyState(), report('error', 'infrastructure'))
  const disconnect = { ...emptyState(), transportStreak: 1, pendingSteer: true, lastReport: report('error') }
  for (const state of [device, toolchain, disconnect]) {
    expect(state.validIterations).toBe(0)
    expect(shouldSteer(state, policy)).toBe(false)
  }
  expect(device.infrastructureStreak).toBe(1)
  expect(stopReason(device, policy)).toBeNull()
  expect(stopReason(applyReport(device, report('error', 'device_unavailable')), policy)).toBe('infrastructure')

  const dir = workspaceDir('canness-v1-pause-')
  const path = join(dir, '.canness', 'state.json')
  const listeners: { event: string; fn: Function }[] = []
  applyLoop({
    tools: { register() {} },
    on(event: string, fn: Function) { listeners.push({ event, fn }) },
  } as never, { workspace: dir, ...policy, minSteerIntervalMs: 0 })
  const stopping = listeners.find(item => item.event === 'agent/turn-stopping')!
  saveState(path, { ...device, ownerSessionId: 'session-a', pendingSteer: true })
  let notices = 0
  const payload = { agent: { session: { id: 'session-a' }, steer() { notices += 1 } } }
  for (let replay = 0; replay < 30; replay += 1) stopping.fn(payload)
  expect(notices).toBe(0)

  saveState(path, { ...emptyState(), ownerSessionId: 'session-a', pendingSteer: true, lastReport: report('perf_fail') })
  stopping.fn(payload)
  expect(notices).toBe(1)
})

test('invalid input does not spend a budget or erase a soft stop', () => {
  const seeded: TaskState = {
    ...emptyState(),
    validIterations: 4,
    heldStop: null,
    lastReport: report('pass'),
    transportStreak: 1,
  }
  expect(stopReason(seeded, policy)).toBe('targetMet')
  const next = applyReport(seeded, report('error', 'invalid_input'))
  expect(next.validIterations).toBe(4)
  expect(next.infrastructureStreak).toBe(0)
  expect(next.transportStreak).toBe(1)
  expect(next.heldStop).toBe('targetMet')
  expect(shouldSteer(next, policy)).toBe(false)
  expect(stopReason(next, policy)).toBe('targetMet')
})

test('an equivalent resubmit keeps a soft stop and a target change clears only that stop', async () => {
  const dir = workspaceDir('canness-v1-hold-')
  const tools: Array<{ name: string; execute(args: unknown): Promise<Record<string, unknown>> }> = []
  applyGenerator({ tools: { register(tool: typeof tools[number]) { tools.push(tool) } } } as never, { workspace: dir })
  const submit = tools.find(tool => tool.name === 'submit_spec')!
  const spec = (target = 50, type = 'elementwise') => ({
    operator_name: 'Add', operator_type: type,
    input_specs: [{ name: 'x', shape: ['16'], dtype: 'float16' }],
    output_specs: [{ name: 'y', shape: ['16'], dtype: 'float16' }],
    target_platform: { chip: 'Ascend910B2' },
    performance_target: { metric: 'kernel_time', target_us: target },
  })
  await submit.execute({ spec: spec() })
  const path = join(dir, '.canness', 'state.json')
  const generationId = loadState(path).generationId
  saveState(path, { ...loadState(path), validIterations: 4, lastReport: { ...report('pass'), generationId: generationId ?? 'gen-0123abcd' } })
  expect(stopReason(loadState(path), policy)).toBe('targetMet')

  expect(await submit.execute({ spec: spec() })).toMatchObject({ carriedOver: true })
  expect(loadState(path)).toMatchObject({ validIterations: 4, heldStop: 'targetMet', lastReport: null })
  expect(stopReason(loadState(path), policy)).toBe('targetMet')

  expect(await submit.execute({ spec: spec(80) })).toMatchObject({ carriedOver: true })
  expect(loadState(path)).toMatchObject({ validIterations: 4, heldStop: null })
  expect(stopReason(loadState(path), policy)).toBeNull()

  saveState(path, { ...loadState(path), heldStop: 'stalled', lastReport: null })
  expect(await submit.execute({ spec: spec(80, 'reduce') })).toMatchObject({ carriedOver: true })
  expect(loadState(path)).toMatchObject({ validIterations: 4, heldStop: null })

  saveState(path, { ...loadState(path), heldStop: 'converged', validIterations: 4 })
  expect(await submit.execute({ spec: spec(80, 'reduce'), reset: true })).toMatchObject({ carriedOver: false })
  expect(loadState(path)).toMatchObject({ validIterations: 0, heldStop: null })
})

test('one workspace lock admits one writer and a dead lock does not clear the budget', () => {
  const first = workspaceDir('canness-v1-lock-a-')
  const second = workspaceDir('canness-v1-lock-b-')
  const releaseA = acquireWorkspace(first)
  const releaseB = acquireWorkspace(second)
  expect(() => acquireWorkspace(first)).toThrow(/already being evaluated/)
  releaseA()
  releaseB()

  const linked = workspaceDir('canness-v1-link-')
  const alias = join(workspaceDir('canness-v1-alias-'), 'ws')
  symlinkSync(first, alias, 'junction')
  const held = acquireWorkspace(first)
  expect(() => acquireWorkspace(alias)).toThrow(/already being evaluated/)
  held()
  expect(linked).not.toBe(alias)

  const guarded = workspaceDir('canness-v1-guard-')
  mkdirSync(join(guarded, '.canness'))
  const state = join(guarded, '.canness', 'state.json')
  writeFileSync(state, '{"validIterations":4}')
  const before = readFileSync(state)
  writeFileSync(join(guarded, '.canness', 'write.lock'), JSON.stringify({
    pid: process.pid, token: 'other-host', at: new Date(Date.now() - 10_000).toISOString(),
  }))
  expect(() => acquireWorkspace(guarded)).toThrow(/budget was not changed/)
  expect(readFileSync(state)).toEqual(before)
  writeFileSync(join(guarded, '.canness', 'write.lock'), JSON.stringify({
    pid: process.pid, token: 'long-live', at: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(),
  }))
  expect(() => acquireWorkspace(guarded)).toThrow(/budget was not changed/)
  expect(readFileSync(state)).toEqual(before)
  const half = join(guarded, '.canness', 'write.lock')
  writeFileSync(half, '{')
  const aged = new Date(Date.now() - 10_000)
  utimesSync(half, aged, aged)
  expect(() => acquireWorkspace(guarded)).toThrow(/unreadable lock/)
  expect(readFileSync(half, 'utf8')).toBe('{')
  expect(readFileSync(state)).toEqual(before)
  rmSync(half)
  const owned = acquireWorkspace(guarded)
  writeFileSync(half, JSON.stringify({ pid: process.pid, token: 'foreign', at: new Date().toISOString() }))
  owned()
  expect(readFileSync(half, 'utf8')).toContain('foreign')
  rmSync(half)

  let pid = 2_000_000
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      process.kill(pid, 0)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EPERM') break
    }
    pid += 1
  }
  writeFileSync(join(guarded, '.canness', 'write.lock'), JSON.stringify({
    pid, token: 'dead', at: new Date().toISOString(),
  }))
  const release = acquireWorkspace(guarded)
  release()
  expect(readFileSync(state)).toEqual(before)
})

test('live admission rejects an unverified result before any budget fold', async () => {
  expect(parseReport({ status: 'compile_fail' }).generationId).toBe('unknown')
  expect(parseReport({ status: 'pass', summary: 'older file' }).status).toBe('pass')
  const generationId = 'gen-0123abcd'
  const legal = {
    generationId, status: 'pass', summary: 'met',
    compile: { ok: true, log: '' }, correctness: { ok: true, maxRelativeError: 0 },
    performance: { kernelTimeUs: 10, targetUs: 50 },
  }
  expect(admitLiveReport(legal, generationId).ok).toBe(true)
  expect(admitLiveReport({ ...legal, generationId: 'gen-other' }, generationId).ok).toBe(false)
  expect(admitLiveReport({ status: 'compile_fail' }, generationId).ok).toBe(false)
  expect(admitLiveReport({ ...legal, correctness: { ok: false, maxRelativeError: 1 } }, generationId).ok).toBe(false)
  expect(admitLiveReport({ ...legal, performance: { kernelTimeUs: 0, targetUs: 50 } }, generationId).ok).toBe(false)
  expect(admitLiveReport({ ...legal, performance: { kernelTimeUs: null, targetUs: 50 } }, generationId).ok).toBe(false)
  expect(admitLiveReport({ ...legal, performance: { kernelTimeUs: null, targetUs: 50 } }, generationId, 'accuracy-only').ok).toBe(true)
  expect(admitLiveReport({
    generationId, status: 'pass', summary: 'built', compile: { ok: true, log: '' }, performance: { kernelTimeUs: null, targetUs: null },
  }, generationId, 'compile-only').ok).toBe(true)
  expect(admitLiveReport({
    ...legal, compile: { ok: false, log: 'missed' }, correctness: { ok: true, maxRelativeError: 0 },
    performance: { kernelTimeUs: 10, targetUs: 50 },
  }, generationId).ok).toBe(false)
  expect(admitLiveReport({
    ...legal, correctness: { ok: false, maxRelativeError: 1 }, performance: { kernelTimeUs: null, targetUs: 50 },
  }, generationId).ok).toBe(false)
  const record = { timestamp: 't', host: 'h', toolchain: 'c', durationMs: 1, params: { phase: 'compile-only' } }
  expect(admitLiveReport({ ...legal, runRecord: record }, generationId).ok).toBe(false)
  expect(admitLiveReport({ ...legal, runRecord: { ...record, params: { phase: 'evaluation' } } }, generationId).ok).toBe(true)
  expect(admitLiveReport({ ...legal, runRecord: { timestamp: 't', host: 'h', toolchain: 'c', durationMs: -1, params: {} } }, generationId).ok).toBe(false)

  const remote = new MemoryRemote()
  const token = 'admit'
  const path = `/out/${generationId}/attempt-${token}/${generationId}/results.json`
  remote.execHandler = () => {
    remote.files.set(path, Buffer.from(JSON.stringify({ status: 'compile_fail' })))
    return { code: 0, stdout: '', stderr: '' }
  }
  const outcome = await runEvaluation({
    files: remote, localPackageDir: pack(), generationId, inbox: '/in', outbox: '/out',
    timeoutMs: 1000, intervalMs: 10, state: { ...emptyState(), validIterations: 3 }, config: policy, token: () => token,
  })
  expect(outcome.admissionFault).toBe(true)
  expect(outcome.resultWritten).toBe(false)
  expect(outcome.state).toMatchObject({ validIterations: 3, compileRetries: 0 })
  expect(outcome.report.summary.startsWith('malformed result:')).toBe(true)
})

test('a malformed local manifest never dials', async () => {
  const dir = pack()
  writeFileSync(join(dir, 'manifest.json'), '{')
  const remote = new MemoryRemote()
  const outcome = await runEvaluation({
    files: remote, localPackageDir: dir, generationId: 'gen-0123abcd', inbox: '/in', outbox: '/out',
    timeoutMs: 1000, intervalMs: 10, state: emptyState(), config: policy,
  })
  expect(outcome.localFault).toBe(true)
  expect(outcome.state.validIterations).toBe(0)
  expect(remote.execCalls).toHaveLength(0)
  expect(remote.files.size).toBe(0)
})

test('a capped stream is not discarded without a confirmed clean exit', async () => {
  for (const started of [
    { code: 1, stdout: 'cut', stderr: '', exitConfirmed: false as const, outputExceeded: true },
    { code: 1, stdout: 'cut', stderr: '', outputExceeded: true },
  ]) {
    const remote = new MemoryRemote()
    const token = '01111111-2222-4333-8444-555555555555'
    remote.execHandler = command => command.includes('--once') ? started : { code: 0, stdout: '', stderr: '' }
    await runEvaluation({
      files: remote, localPackageDir: pack(), generationId: 'gen-0123abcd', inbox: '/in', outbox: '/out',
      timeoutMs: 1000, intervalMs: 10, state: emptyState(), config: policy, token: () => token, retainAttempts: 8,
    })
    expect(remote.execCalls.at(-1)).not.toContain('--discard-current')
  }
})

test('a hung remote read loses to the deadline and an abort cancels the wait', async () => {
  const hung = {
    async readFile(): Promise<Uint8Array | null> {
      await new Promise(resolve => setTimeout(resolve, 2_000))
      return Buffer.from('late')
    },
  }
  const started = Date.now()
  await expect(waitForRemoteFile(hung, '/out/results.json', { timeoutMs: 40, intervalMs: 10 })).rejects.toThrow('timeout')
  expect(Date.now() - started).toBeLessThan(1_000)
  const ready = { async readFile(): Promise<Uint8Array | null> { return Buffer.from('ok') } }
  await expect(waitForRemoteFile(ready, '/out/results.json', { timeoutMs: 50, intervalMs: 10 })).resolves.toEqual(Buffer.from('ok'))
  await expect(waitForRemoteFile(ready, '/out/results.json', {
    timeoutMs: 1_000, intervalMs: 10, signal: AbortSignal.abort(),
  })).rejects.toThrow('cancelled')
})

test('the byte cap can hold a legal 8 MiB download', () => {
  const legal = 8 * 1024 * 1024
  expect(STREAM_BYTE_CAP).toBeGreaterThan(Math.ceil(legal / 3) * 4 + 1024)
})

test('binding drift and cancellation upload nothing, and resume retries the same task once', async () => {
  const dir = workspaceDir('canness-v1-bind-')
  const settings = { approval: '', endpoint: 'old:22', device: '', hostFingerprint: '' }
  const tools: Array<{ name: string; execute(args: unknown): Promise<{ generationId?: string }> }> = []
  applyGenerator({
    tools: { register(tool: typeof tools[number]) { tools.push(tool) } },
    get(name: string) { return name.startsWith('canness:target-approval:') ? () => settings : undefined },
  } as never, { workspace: dir })
  const submit = tools.find(tool => tool.name === 'submit_spec')!
  const spec = {
    operator_name: 'Add', operator_type: 'elementwise',
    input_specs: [{ name: 'x', shape: ['16'], dtype: 'float16' }],
    output_specs: [{ name: 'y', shape: ['16'], dtype: 'float16' }],
    target_platform: { chip: 'Ascend910B2' },
    performance_target: { metric: 'kernel_time', target_us: 50 },
  }
  const place = (generationId: string) => {
    const packageDir = join(dir, 'packages', generationId)
    mkdirSync(packageDir, { recursive: true })
    writeFileSync(join(packageDir, 'manifest.json'), '{}')
  }
  place((await submit.execute({ spec })).generationId!)
  writeFileSync(join(dir, 'id_key'), 'KEY')

  let dials = 0
  const remote = new MemoryRemote()
  remote.execHandler = command => {
    const outbox = command.match(/--outbox '([^']+)'/u)?.[1]
    const generationId = command.match(/--generation '([^']+)'/u)?.[1]
    if (outbox && generationId) {
      remote.files.set(`${outbox}/${generationId}/results.json`, Buffer.from(JSON.stringify({
        generationId, status: 'pass', summary: 'met',
        compile: { ok: true, log: '' }, correctness: { ok: true, maxRelativeError: 0 },
        performance: { kernelTimeUs: 10, targetUs: 50 },
      })))
    }
    return { code: 0, stdout: '', stderr: '' }
  }
  const evalTools: Array<{ name: string; execute(args: unknown, exec?: { signal?: AbortSignal }): Promise<Record<string, unknown>> }> = []
  applyEval({
    tools: { register(tool: typeof evalTools[number]) { evalTools.push(tool) } },
    get() { return undefined },
    provide() {},
  } as never, {
    workspace: dir,
    host: { get: () => 'npu' }, port: { get: () => 22 }, username: { get: () => 'canness' },
    privateKeyPath: { get: () => join(dir, 'id_key') }, passwordEnv: { get: () => 'CANNNESS_SSH_PASSWORD' },
    allowUnpinnedSsh: { get: () => true },
    inbox: { get: () => '/in' }, outbox: { get: () => '/out' }, timeoutSec: { get: () => 5 }, pollIntervalMs: { get: () => 1 },
    maxIterations: { get: () => 10 }, maxCompileRetries: { get: () => 3 }, negativeStreakLimit: { get: () => 3 }, convergenceThreshold: { get: () => 0.05 },
  }, async () => {
    dials += 1
    return remote
  })
  const run = evalTools.find(tool => tool.name === 'run_evaluation')!
  const drifted = await run.execute({})
  expect(drifted.blockedBy).toBe('validation')
  expect(String(drifted.summary)).toContain('budget was not changed')
  expect(dials).toBe(0)
  expect(loadState(join(dir, '.canness', 'state.json')).validIterations).toBe(0)

  settings.endpoint = 'npu:22'
  const again = await submit.execute({ spec })
  place(again.generationId!)
  expect(await run.execute({})).toMatchObject({ status: 'pass' })
  expect(dials).toBe(1)
  expect(loadState(join(dir, '.canness', 'state.json')).validIterations).toBe(1)

  const stopped = workspaceDir('canness-v1-resume-')
  const generationId = 'gen-0123abcd'
  mkdirSync(join(stopped, 'packages', generationId), { recursive: true })
  writeFileSync(join(stopped, 'packages', generationId, 'manifest.json'), '{}')
  writeFileSync(join(stopped, 'id_key'), 'KEY')
  saveState(join(stopped, '.canness', 'state.json'), {
    ...emptyState(), generationId, validIterations: 4, infrastructureStreak: 2,
    pendingStage: 'run_evaluation', lastReport: report('error', 'infrastructure'),
  })
  let resumedDials = 0
  const stoppedTools: typeof evalTools = []
  applyEval({
    tools: { register(tool: typeof evalTools[number]) { stoppedTools.push(tool) } },
    get() { return undefined },
    provide() {},
  } as never, {
    workspace: stopped,
    host: { get: () => 'npu' }, port: { get: () => 22 }, username: { get: () => 'canness' },
    privateKeyPath: { get: () => join(stopped, 'id_key') }, passwordEnv: { get: () => 'CANNNESS_SSH_PASSWORD' },
    allowUnpinnedSsh: { get: () => true },
    inbox: { get: () => '/in' }, outbox: { get: () => '/out' }, timeoutSec: { get: () => 5 }, pollIntervalMs: { get: () => 1 },
    maxIterations: { get: () => 10 }, maxCompileRetries: { get: () => 3 }, negativeStreakLimit: { get: () => 3 }, convergenceThreshold: { get: () => 0.05 },
  }, async () => {
    resumedDials += 1
    return remote
  })
  const stoppedRun = stoppedTools.find(tool => tool.name === 'run_evaluation')!
  expect(await stoppedRun.execute({ force: true })).toMatchObject({ blockedBy: 'policy', stopReason: 'infrastructure' })
  expect(resumedDials).toBe(0)
  expect(loadState(join(stopped, '.canness', 'state.json')).validIterations).toBe(4)
  expect(String((await stoppedRun.execute({ resume: true })).status)).toBe('pass')
  expect(resumedDials).toBe(1)
  expect(loadState(join(stopped, '.canness', 'state.json')).validIterations).toBe(5)

  const cancelDir = workspaceDir('canness-v1-cancel-')
  const cancelGeneration = 'gen-0123abcd'
  mkdirSync(join(cancelDir, 'packages', cancelGeneration), { recursive: true })
  writeFileSync(join(cancelDir, 'packages', cancelGeneration, 'manifest.json'), '{}')
  writeFileSync(join(cancelDir, 'id_key'), 'KEY')
  saveState(join(cancelDir, '.canness', 'state.json'), { ...emptyState(), generationId: cancelGeneration, validIterations: 2 })
  let cancelDials = 0
  const cancelTools: typeof evalTools = []
  applyEval({
    tools: { register(tool: typeof evalTools[number]) { cancelTools.push(tool) } },
    get() { return undefined },
    provide() {},
  } as never, {
    workspace: cancelDir,
    host: { get: () => 'npu' }, port: { get: () => 22 }, username: { get: () => 'canness' },
    privateKeyPath: { get: () => join(cancelDir, 'id_key') }, passwordEnv: { get: () => 'CANNNESS_SSH_PASSWORD' },
    allowUnpinnedSsh: { get: () => true },
    inbox: { get: () => '/in' }, outbox: { get: () => '/out' }, timeoutSec: { get: () => 5 }, pollIntervalMs: { get: () => 1 },
    maxIterations: { get: () => 10 }, maxCompileRetries: { get: () => 3 }, negativeStreakLimit: { get: () => 3 }, convergenceThreshold: { get: () => 0.05 },
  }, async () => {
    cancelDials += 1
    return remote
  })
  const ac = new AbortController()
  ac.abort()
  const cancelled = await cancelTools.find(tool => tool.name === 'run_evaluation')!.execute({}, { signal: ac.signal })
  expect(String(cancelled.summary)).toContain('cancelled')
  expect(cancelDials).toBe(0)
  expect(loadState(join(cancelDir, '.canness', 'state.json')).validIterations).toBe(2)
})

test('startup health names a missing bundle and accepts the 0.3 host range', () => {
  expect(peerSatisfies('0.3.0-rc.3', '^0.3.0-rc.3')).toBe(true)
  expect(peerSatisfies('0.3.0-rc.4', '^0.3.0-rc.3')).toBe(true)
  expect(peerSatisfies('0.3.0', '^0.3.0-rc.3')).toBe(true)
  expect(peerSatisfies('0.4.0-rc.1', '^0.3.0-rc.3')).toBe(false)
  expect(peerSatisfies('4.2.1', '~4.2.1')).toBe(true)
  expect(peerSatisfies('4.3.0', '~4.2.1')).toBe(false)
  expect(peerSatisfies('0.3.0-rc.3', '>=0.3.0-rc.3 <0.4.0')).toBe(true)
  expect(peerSatisfies('0.4.0', '>=0.3.0-rc.3 <0.4.0')).toBe(false)
  expect(peerSatisfies('4.0.5', '4.0.5')).toBe(true)
  const root = workspaceDir('canness-v1-health-')
  const lib = join(root, 'lib')
  mkdirSync(lib)
  writeFileSync(join(root, 'package.json'), JSON.stringify({
    peerDependencies: { '@deepseek-ai/dsh-tools': '^0.3.0-rc.3' },
  }))
  for (const file of ['index.js', 'knowledge.js', 'generator.js', 'loop.js', 'remote-api.js']) {
    writeFileSync(join(lib, file), '')
  }
  const missing = collectStartupHealth(lib)
  expect(missing.ok).toBe(false)
  expect(missing.messages.join('\n')).toContain('missing bundle canness-eval')
  const healthy = collectStartupHealth()
  expect(healthy.messages, healthy.messages.join('\n')).toEqual([])
  expect(healthy.ok).toBe(true)
})

test('pre-step reserves the notice until the host accepts it', async () => {
  const dir = workspaceDir('canness-v1-offer-')
  const path = join(dir, '.canness', 'state.json')
  const listeners: { event: string; fn: Function }[] = []
  applyLoop({
    tools: { register() {} },
    on(event: string, fn: Function) { listeners.push({ event, fn }) },
  } as never, { workspace: dir, ...policy, minSteerIntervalMs: 0 })
  const pre = listeners.find(item => item.event === 'agent/pre-step')!
  const enter = async () => ({ kind: 'enter' as const, messages: [] as { content: { type: string; text: string }[] }[] })
  const owner = { agent: { session: { id: 'session-a' } } }
  saveState(path, { ...emptyState(), ownerSessionId: 'session-a', pendingSteer: true, lastReport: report('perf_fail') })
  const first = await pre.fn(owner, enter)
  expect(first.messages).toHaveLength(1)
  expect(loadState(path)).toMatchObject({ steerDelivery: 'reserved', pendingSteer: true })
  expect((await pre.fn(owner, enter)).messages).toHaveLength(0)
  expect(loadState(path).steerDelivery).toBe('reserved')
  const text = first.messages[0].content.find((block: { type: string; text?: string }) => block.type === 'text')?.text ?? ''
  const accepted = await pre.fn(owner, async () => ({
    kind: 'enter' as const,
    messages: [{ content: [{ type: 'text', text }] }],
  }))
  expect(accepted.messages).toHaveLength(1)
  expect(loadState(path)).toMatchObject({ steerDelivery: 'delivered', pendingSteer: false, steerReservationId: null })

  saveState(path, { ...loadState(path), pendingSteer: true, steerDelivery: 'reserved', steerReservationId: 'crashed' })
  const again: { event: string; fn: Function }[] = []
  applyLoop({
    tools: { register() {} },
    on(event: string, fn: Function) { again.push({ event, fn }) },
  } as never, { workspace: dir, ...policy, minSteerIntervalMs: 0 })
  const fresh = again.find(item => item.event === 'agent/pre-step')!
  expect((await fresh.fn(owner, enter)).messages).toHaveLength(0)
  expect(loadState(path).steerDelivery).toBe('uncertain')
})

test('result reads on both exit paths lose to one deadline and cancel does not fold', async () => {
  const generationId = 'gen-0123abcd'
  const hangRead = (remote: MemoryRemote, onRead?: () => void) => {
    const original = remote.readFile.bind(remote)
    remote.readFile = async (path: string) => {
      if (path.endsWith('results.json')) {
        onRead?.()
        return new Promise(() => undefined)
      }
      return original(path)
    }
  }
  for (const code of [0, 124]) {
    const remote = new MemoryRemote()
    remote.execHandler = () => ({ code, stdout: '', stderr: '' })
    hangRead(remote)
    const started = Date.now()
    const outcome = await runEvaluation({
      files: remote, localPackageDir: pack(), generationId, inbox: '/in', outbox: '/out',
      timeoutMs: 40, intervalMs: 10, state: { ...emptyState(), validIterations: 2 }, config: policy,
    })
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(outcome.report.status).toBe('timeout')
    expect(outcome.cancelled).toBeUndefined()
    expect(outcome.state.timeouts).toBe(1)
    expect(outcome.state.validIterations).toBe(2)
    expect(remote.execCalls).toHaveLength(1)
  }
  for (const code of [0, 124]) {
    const remote = new MemoryRemote()
    const ac = new AbortController()
    remote.execHandler = () => ({ code, stdout: '', stderr: '' })
    hangRead(remote, () => ac.abort())
    const outcome = await runEvaluation({
      files: remote, localPackageDir: pack(), generationId, inbox: '/in', outbox: '/out',
      timeoutMs: 10_000, intervalMs: 10, state: { ...emptyState(), validIterations: 2 }, config: policy,
      signal: ac.signal,
    })
    expect(outcome.cancelled).toBe(true)
    expect(outcome.report.summary).toContain('cancelled')
    expect(outcome.state.timeouts).toBe(0)
    expect(outcome.state.validIterations).toBe(2)
    expect(remote.execCalls).toHaveLength(1)
  }
})

test('a cancelled result read releases the lock even when remote cleanup cannot finish', async () => {
  const generationId = 'gen-0123abcd'
  const start = (code: number) => {
    const dir = workspaceDir('canness-v1-read-')
    mkdirSync(join(dir, 'packages', generationId), { recursive: true })
    writeFileSync(join(dir, 'packages', generationId, 'manifest.json'), '{}')
    writeFileSync(join(dir, 'id_key'), 'KEY')
    saveState(join(dir, '.canness', 'state.json'), { ...emptyState(), generationId, validIterations: 2 })
    const remote = new MemoryRemote()
    const ac = new AbortController()
    let removals = 0
    remote.removeFile = async () => {
      removals += 1
      return new Promise(() => undefined)
    }
    remote.close = () => new Promise(() => undefined)
    let sawRead: () => void = () => {}
    const seen = new Promise<void>(resolve => { sawRead = resolve })
    remote.execHandler = () => ({ code, stdout: '', stderr: '' })
    const original = remote.readFile.bind(remote)
    remote.readFile = async (path: string) => {
      if (path.endsWith('results.json')) {
        sawRead()
        return new Promise(() => undefined)
      }
      return original(path)
    }
    const tools: Array<{ name: string; execute(args: unknown, exec?: { signal?: AbortSignal }): Promise<Record<string, unknown>> }> = []
    applyEval({
      tools: { register(tool: typeof tools[number]) { tools.push(tool) } },
      get() { return undefined },
      provide() {},
    } as never, {
      workspace: dir,
      host: { get: () => 'npu' }, port: { get: () => 22 }, username: { get: () => 'canness' },
      privateKeyPath: { get: () => join(dir, 'id_key') }, passwordEnv: { get: () => 'CANNNESS_SSH_PASSWORD' },
      allowUnpinnedSsh: { get: () => true },
      inbox: { get: () => '/in' }, outbox: { get: () => '/out' }, timeoutSec: { get: () => 30 }, pollIntervalMs: { get: () => 1 },
      maxIterations: { get: () => 10 }, maxCompileRetries: { get: () => 3 }, negativeStreakLimit: { get: () => 3 }, convergenceThreshold: { get: () => 0.05 },
    }, async () => remote)
    return { dir, ac, seen, remote, removals: () => removals, run: tools.find(tool => tool.name === 'run_evaluation')! }
  }
  for (const code of [0, 124]) {
    const { dir, ac, seen, remote, removals, run } = start(code)
    const pending = run.execute({}, { signal: ac.signal })
    await seen
    ac.abort()
    const result = await pending
    expect(String(result.summary)).toContain('cancelled')
    expect(loadState(join(dir, '.canness', 'state.json'))).toMatchObject({
      validIterations: 2, timeouts: 0, pendingSteer: false,
    })
    expect(remote.execCalls).toHaveLength(1)
    expect(removals()).toBe(0)
    const release = acquireWorkspace(dir)
    release()
  }
})

test('cancellation interrupts an already running cleanup without discarding the attempt', async () => {
  const dir = workspaceDir('canness-v1-cleanup-')
  const remote = new MemoryRemote()
  const abort = new AbortController()
  let cleanupStarted = false
  remote.removeFile = async () => {
    cleanupStarted = true
    abort.abort()
    return new Promise(() => undefined)
  }
  remote.execHandler = () => ({ code: 0, stdout: '', stderr: '' })
  const state = { ...emptyState(), packageHash: 'fixture' }
  const outcome = await runEvaluation({
    files: remote, localPackageDir: dir, generationId: 'gen-0123abcd',
    inbox: '/in', outbox: '/out', timeoutMs: 10, intervalMs: 1,
    retainAttempts: 1, state, config: policy, signal: abort.signal,
  })
  expect(cleanupStarted).toBe(true)
  expect(outcome.report.status).toBe('timeout')
  expect(remote.execCalls).toHaveLength(1)
})

test('two processes take one stale lock and a young fragment is left in place', async () => {
  const root = workspaceDir('canness-v1-race-')
  const entry = join(root, 'lock-entry.mjs')
  const child = join(root, 'child.mjs')
  await build({
    entryPoints: [fileURLToPath(new URL('../src/workspace-lock.ts', import.meta.url))],
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile: entry,
    logLevel: 'silent',
    plugins: [{
      name: 'ts-specifier',
      setup(result) {
        result.onResolve({ filter: /^\..*\.js$/ }, args => {
          if (args.importer === '') return null
          const candidate = join(dirname(args.importer), args.path.replace(/\.js$/, '.ts'))
          return existsSync(candidate) ? { path: candidate } : null
        })
      },
    }],
  })
  writeFileSync(child, [
    "import fs, { appendFileSync, existsSync, writeFileSync } from 'node:fs'",
    "import { syncBuiltinESMExports } from 'node:module'",
    "import { pathToFileURL } from 'node:url'",
    'const [entry, mode, workspace, marker, releaseFlag, outcome] = process.argv.slice(2)',
    'const note = (text) => { try { writeFileSync(outcome || marker, text) } catch (error) { process.stderr.write(String(error)) } }',
    "if (mode === 'race') {",
    '  const read = fs.readFileSync',
    '  let classified = false',
    '  fs.readFileSync = (path, ...args) => {',
    '    const bytes = read(path, ...args)',
    "    if (!classified && String(path).endsWith('write.lock') && String(bytes).includes('dead')) {",
    '      classified = true',
    "      const isFirst = outcome.endsWith('result-0.txt')",
    "      if (!isFirst) writeFileSync(marker + '.classified', '')",
    "      const barrier = isFirst ? marker + '.classified' : outcome.replace('result-1.txt', 'result-0.txt')",
    '      const deadline = Date.now() + 5_000',
    '      while (!existsSync(barrier) && Date.now() < deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)',
    "      if (!existsSync(barrier)) throw new Error('stale-lock test barrier timed out')",
    '    }',
    '    return bytes',
    '  }',
    '  syncBuiltinESMExports()',
    '}',
    'try {',
    '  const imported = await import(pathToFileURL(entry).href)',
    '  const release = imported.acquireWorkspace(workspace)',
    "  if (mode === 'race') appendFileSync(marker, 'start\\n')",
    "  note('acquired')",
    "  if (mode === 'race') {",
    '    while (!existsSync(releaseFlag)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30)',
    '  }',
    '  release()',
    '} catch (error) {',
    '  note(error instanceof Error && /budget was not changed|already being evaluated/.test(error.message) ? \'refused\' : `error:${error}`)',
    '}',
    '',
  ].join('\n'))
  const stop = (pid: number | undefined) => {
    if (pid === undefined) return
    try { execFileSync('taskkill', ['/F', '/PID', String(pid), '/T'], { stdio: 'ignore' }) } catch { /* already gone */ }
  }
  const ws = workspaceDir('canness-v1-race-ws-')
  mkdirSync(join(ws, '.canness'))
  const state = join(ws, '.canness', 'state.json')
  const body = '{"validIterations":1}'
  writeFileSync(state, body)
  const lock = join(ws, '.canness', 'write.lock')
  writeFileSync(lock, '{')
  const young = join(root, 'young.txt')
  const youngProc = spawn(process.execPath, [child, entry, 'wait', ws, young, young, young], { stdio: 'ignore' })
  await new Promise(resolve => setTimeout(resolve, 300))
  expect(readFileSync(lock, 'utf8')).toBe('{')
  stop(youngProc.pid)
  await Promise.race([
    new Promise(resolve => youngProc.on('exit', resolve)),
    new Promise(resolve => setTimeout(resolve, 1_000)),
  ])
  rmSync(lock, { force: true })

  let pid = 2_000_000
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      process.kill(pid, 0)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EPERM') break
    }
    pid += 1
  }
  writeFileSync(lock, JSON.stringify({ pid, token: 'dead', at: new Date().toISOString() }))
  const starts = join(root, 'starts.txt')
  const releaseFlag = join(root, 'release')
  writeFileSync(starts, '')
  const results = [0, 1].map(index => join(root, `result-${index}.txt`))
  const kids = results.map(result => spawn(process.execPath, [child, entry, 'race', ws, starts, releaseFlag, result], { stdio: 'ignore' }))
  try {
    const deadline = Date.now() + 8_000
    while (results.some(result => !existsSync(result))) {
      if (Date.now() > deadline) break
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    const observed = results.map(result => existsSync(result) ? readFileSync(result, 'utf8') : 'missing')
    expect(observed.slice().sort()).toEqual(['acquired', 'refused'])
    expect(readFileSync(starts, 'utf8').trim().split('\n').filter(Boolean)).toEqual(['start'])
    expect(readFileSync(state, 'utf8')).toBe(body)
  } finally {
    writeFileSync(releaseFlag, 'go')
    await Promise.race([
      Promise.all(kids.map(kid => new Promise(resolve => kid.on('exit', resolve)))),
      new Promise(resolve => setTimeout(resolve, 1_000)),
    ])
    for (const kid of kids) stop(kid.pid)
  }
  expect(readFileSync(state, 'utf8')).toBe(body)
}, 20_000)

test('binding drift blocks a new eval and a cache hit that would upload', async () => {
  const generationId = 'gen-0123abcd'
  const seed = (binding: { endpoint?: string; device?: string; hostFingerprint?: string; soc?: string }) => {
    const dir = workspaceDir('canness-v1-drift-')
    mkdirSync(join(dir, 'packages', generationId), { recursive: true })
    writeFileSync(join(dir, 'packages', generationId, 'manifest.json'), '{}')
    writeFileSync(join(dir, 'id_key'), 'KEY')
    saveState(join(dir, '.canness', 'state.json'), {
      ...emptyState(), generationId,
      evaluationBinding: {
        endpoint: binding.endpoint ?? 'npu:22', device: binding.device ?? '', hostFingerprint: binding.hostFingerprint ?? '', soc: binding.soc ?? '',
      },
    })
    return dir
  }
  const cases = [
    { name: 'endpoint', dir: seed({ endpoint: 'old:22' }), host: 'npu', device: '', defaultDevice: '7', fingerprint: '', observedSoc: '' },
    { name: 'fingerprint', dir: seed({ hostFingerprint: 'aa' }), host: 'npu', device: '', defaultDevice: '7', fingerprint: 'bb', observedSoc: '' },
    { name: 'device', dir: seed({ device: '0' }), host: 'npu', device: '1', defaultDevice: '7', fingerprint: '', observedSoc: '' },
    { name: 'default-device', dir: seed({ device: '' }), host: 'npu', device: '', defaultDevice: '3', fingerprint: '', observedSoc: '' },
    { name: 'soc', dir: seed({ soc: 'Ascend910B2' }), host: 'npu', device: '', defaultDevice: '7', fingerprint: '', observedSoc: 'Ascend910B4' },
  ]
  for (const item of cases) {
    let dials = 0
    const tools: Array<{ name: string; execute(args: unknown): Promise<Record<string, unknown>> }> = []
    applyEval({
      tools: { register(tool: typeof tools[number]) { tools.push(tool) } },
      get() { return undefined },
      provide() {},
    } as never, {
      workspace: item.dir,
      host: { get: () => item.host }, port: { get: () => 22 }, username: { get: () => 'canness' },
      privateKeyPath: { get: () => join(item.dir, 'id_key') }, passwordEnv: { get: () => 'CANNNESS_SSH_PASSWORD' },
      allowUnpinnedSsh: { get: () => true },
      hostFingerprint: { get: () => item.fingerprint },
      device: { get: () => item.device },
      defaultDevice: { get: () => item.defaultDevice },
      observedSoc: { get: () => item.observedSoc },
      inbox: { get: () => '/in' }, outbox: { get: () => '/out' }, timeoutSec: { get: () => 5 }, pollIntervalMs: { get: () => 1 },
      maxIterations: { get: () => 10 }, maxCompileRetries: { get: () => 3 }, negativeStreakLimit: { get: () => 3 }, convergenceThreshold: { get: () => 0.05 },
    }, async () => { dials += 1; return new MemoryRemote() })
    const drifted = await tools.find(tool => tool.name === 'run_evaluation')!.execute({})
    expect(drifted.blockedBy, item.name).toBe('validation')
    expect(String(drifted.summary), item.name).toContain('budget was not changed')
    expect(dials, item.name).toBe(0)
    expect(loadState(join(item.dir, '.canness', 'state.json')).validIterations, item.name).toBe(0)
  }

  const cached = seed({})
  const remote = new MemoryRemote()
  remote.execHandler = command => {
    const outbox = command.match(/--outbox '([^']+)'/u)?.[1]
    const id = command.match(/--generation '([^']+)'/u)?.[1]
    if (outbox && id) {
      remote.files.set(`${outbox}/${id}/results.json`, Buffer.from(JSON.stringify({
        generationId: id, status: 'pass', summary: 'met',
        compile: { ok: true, log: '' }, correctness: { ok: true, maxRelativeError: 0 },
        performance: { kernelTimeUs: 10, targetUs: 50 },
      })))
    }
    return { code: 0, stdout: '', stderr: '' }
  }
  let host = 'npu'
  let dials = 0
  const tools: Array<{ name: string; execute(args: unknown): Promise<Record<string, unknown>> }> = []
  applyEval({
    tools: { register(tool: typeof tools[number]) { tools.push(tool) } },
    get() { return undefined },
    provide() {},
  } as never, {
    workspace: cached,
    host: { get: () => host }, port: { get: () => 22 }, username: { get: () => 'canness' },
    privateKeyPath: { get: () => join(cached, 'id_key') }, passwordEnv: { get: () => 'CANNNESS_SSH_PASSWORD' },
    allowUnpinnedSsh: { get: () => true },
    device: { get: () => '' }, defaultDevice: { get: () => '7' }, observedSoc: { get: () => '' },
    inbox: { get: () => '/in' }, outbox: { get: () => '/out' }, timeoutSec: { get: () => 5 }, pollIntervalMs: { get: () => 1 },
    maxIterations: { get: () => 10 }, maxCompileRetries: { get: () => 3 }, negativeStreakLimit: { get: () => 3 }, convergenceThreshold: { get: () => 0.05 },
  }, async () => { dials += 1; return remote })
  const run = tools.find(tool => tool.name === 'run_evaluation')!
  expect(await run.execute({})).toMatchObject({ status: 'pass' })
  expect(dials).toBe(1)
  const calls = remote.execCalls.length
  const source = join(cached, 'exported')
  mkdirSync(source)
  const script = '#!/bin/bash\n'
  writeFileSync(join(source, 'build.sh'), script)
  writeFileSync(join(source, 'provenance.json'), JSON.stringify({
    generationId, packageHash: packageHash(join(cached, 'packages', generationId)),
    files: { 'build.sh': createHash('sha256').update(script).digest('hex') },
  }))
  host = 'other'
  const uploaded = await run.execute({ submission: { source_dir: 'exported' } })
  expect(uploaded.blockedBy).toBe('validation')
  expect(String(uploaded.summary)).toContain('budget was not changed')
  expect(dials).toBe(1)
  expect(remote.execCalls.length).toBe(calls)
  expect(loadState(join(cached, '.canness', 'state.json')).validIterations).toBe(1)

  const confirmed = workspaceDir('canness-v1-reconfirm-')
  const settings = { approval: '', endpoint: 'npu:22', device: '', hostFingerprint: '' }
  const specTools: Array<{ name: string; execute(args: unknown): Promise<{ generationId?: string }> }> = []
  applyGenerator({
    tools: { register(tool: typeof specTools[number]) { specTools.push(tool) } },
    get(name: string) { return name.startsWith('canness:target-approval:') ? () => settings : undefined },
  } as never, { workspace: confirmed })
  const spec = {
    operator_name: 'Add', operator_type: 'elementwise',
    input_specs: [{ name: 'x', shape: ['16'], dtype: 'float16' }],
    output_specs: [{ name: 'y', shape: ['16'], dtype: 'float16' }],
    target_platform: { chip: 'Ascend910B2' },
    performance_target: { metric: 'kernel_time', target_us: 50 },
  }
  const submitted = await specTools.find(tool => tool.name === 'submit_spec')!.execute({ spec })
  const packageDir = join(confirmed, 'packages', submitted.generationId!)
  mkdirSync(packageDir, { recursive: true })
  writeFileSync(join(packageDir, 'manifest.json'), '{}')
  writeFileSync(join(confirmed, 'id_key'), 'KEY')
  let confirmedDials = 0
  const confirmedTools: Array<{ name: string; execute(args: unknown): Promise<Record<string, unknown>> }> = []
  applyEval({
    tools: { register(tool: typeof confirmedTools[number]) { confirmedTools.push(tool) } },
    get() { return undefined },
    provide() {},
  } as never, {
    workspace: confirmed,
    host: { get: () => 'npu' }, port: { get: () => 22 }, username: { get: () => 'canness' },
    privateKeyPath: { get: () => join(confirmed, 'id_key') }, passwordEnv: { get: () => 'CANNNESS_SSH_PASSWORD' },
    allowUnpinnedSsh: { get: () => true },
    device: { get: () => '' }, defaultDevice: { get: () => '3' }, observedSoc: { get: () => '' },
    inbox: { get: () => '/in' }, outbox: { get: () => '/out' }, timeoutSec: { get: () => 5 }, pollIntervalMs: { get: () => 1 },
    maxIterations: { get: () => 10 }, maxCompileRetries: { get: () => 3 }, negativeStreakLimit: { get: () => 3 }, convergenceThreshold: { get: () => 0.05 },
  }, async () => { confirmedDials += 1; return remote })
  const confirmedRun = confirmedTools.find(tool => tool.name === 'run_evaluation')!
  expect((await confirmedRun.execute({})).blockedBy).toBe('validation')
  expect(confirmedDials).toBe(0)
  settings.device = '3'
  const next = await specTools.find(tool => tool.name === 'submit_spec')!.execute({ spec })
  mkdirSync(join(confirmed, 'packages', next.generationId!), { recursive: true })
  writeFileSync(join(confirmed, 'packages', next.generationId!, 'manifest.json'), '{}')
  expect(await confirmedRun.execute({})).toMatchObject({ status: 'pass' })
  expect(confirmedDials).toBe(1)
  expect(remote.execCalls.find(command => command.includes(`--generation '${next.generationId}'`))).toContain("--device '3'")
  const confirmedExport = join(confirmed, 'exported')
  mkdirSync(confirmedExport)
  writeFileSync(join(confirmedExport, 'build.sh'), script)
  writeFileSync(join(confirmedExport, 'provenance.json'), JSON.stringify({
    generationId: next.generationId,
    packageHash: packageHash(join(confirmed, 'packages', next.generationId!)),
    files: { 'build.sh': createHash('sha256').update(script).digest('hex') },
  }))
  await confirmedRun.execute({ submission: { source_dir: 'exported' } })
  expect(remote.execCalls.find(command => command.includes('validate_submission.py'))).toContain("--device-id '3'")
})

test('a verified runner result clears transportStreak and invalid_input keeps it', async () => {
  const generationId = 'gen-0123abcd'
  const mount = (kind: 'pass' | 'invalid_input') => {
    const dir = workspaceDir('canness-v1-transport-')
    mkdirSync(join(dir, 'packages', generationId), { recursive: true })
    writeFileSync(join(dir, 'packages', generationId, 'manifest.json'), '{}')
    writeFileSync(join(dir, 'id_key'), 'KEY')
    saveState(join(dir, '.canness', 'state.json'), {
      ...emptyState(), generationId, validIterations: 3, transportStreak: 1,
    })
    const remote = new MemoryRemote()
    remote.execHandler = command => {
      const outbox = command.match(/--outbox '([^']+)'/u)?.[1]
      const id = command.match(/--generation '([^']+)'/u)?.[1]
      if (outbox && id) {
        const report = kind === 'pass'
          ? {
              generationId: id, status: 'pass', summary: 'met',
              compile: { ok: true, log: '' }, correctness: { ok: true, maxRelativeError: 0 },
              performance: { kernelTimeUs: 10, targetUs: 50 },
            }
          : {
              generationId: id, status: 'error', summary: 'malformed manifest',
              compile: { ok: false, log: '' }, correctness: { ok: false, maxRelativeError: null },
              performance: { kernelTimeUs: null, targetUs: null },
              runRecord: {
                timestamp: 't', host: 'h', toolchain: 'c', durationMs: 1,
                params: { failureKind: 'invalid_input', phase: 'evaluation' },
              },
            }
        remote.files.set(`${outbox}/${id}/results.json`, Buffer.from(JSON.stringify(report)))
      }
      return { code: 0, stdout: '', stderr: '' }
    }
    const tools: Array<{ name: string; execute(args: unknown): Promise<Record<string, unknown>> }> = []
    applyEval({
      tools: { register(tool: typeof tools[number]) { tools.push(tool) } },
      get() { return undefined },
      provide() {},
    } as never, {
      workspace: dir,
      host: { get: () => 'npu' }, port: { get: () => 22 }, username: { get: () => 'canness' },
      privateKeyPath: { get: () => join(dir, 'id_key') }, passwordEnv: { get: () => 'CANNNESS_SSH_PASSWORD' },
      allowUnpinnedSsh: { get: () => true },
      inbox: { get: () => '/in' }, outbox: { get: () => '/out' }, timeoutSec: { get: () => 5 }, pollIntervalMs: { get: () => 1 },
      maxIterations: { get: () => 10 }, maxCompileRetries: { get: () => 3 }, negativeStreakLimit: { get: () => 3 }, convergenceThreshold: { get: () => 0.05 },
    }, async () => remote)
    return { dir, run: tools.find(tool => tool.name === 'run_evaluation')! }
  }
  const passed = mount('pass')
  expect(await passed.run.execute({})).toMatchObject({ status: 'pass' })
  expect(loadState(join(passed.dir, '.canness', 'state.json'))).toMatchObject({ transportStreak: 0, validIterations: 4 })
  const invalid = mount('invalid_input')
  const invalidResult = await invalid.run.execute({})
  expect(invalidResult.status).toBe('error')
  expect(loadState(join(invalid.dir, '.canness', 'state.json'))).toMatchObject({
    transportStreak: 1, validIterations: 3, pendingSteer: false, infrastructureStreak: 0,
  })
})

function pack(): string {
  const dir = workspaceDir('canness-v1-pkg-')
  writeFileSync(join(dir, 'manifest.json'), '{}')
  return dir
}

import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import type { Volatile } from '@deepseek-ai/cordis'
import * as knowledge from '../src/knowledge.ts'
import * as generator from '../src/generator.ts'
import * as evalPlugin from '../src/eval.ts'
import * as loop from '../src/loop.ts'
import { emptyState, enhancementBlock, shouldSteer, stopReason, type PolicyConfig } from '../src/policy.ts'
import { buildTestPackage, packageHash, writeOperator } from '../src/package-files.ts'
import { sha256 } from '../src/provenance.ts'
import { parseSpec } from '../src/spec.ts'
import { MemoryRemote, type RemoteHost } from '../src/remote.ts'
import type { EvalReport } from '../src/report.ts'
import { loadState, saveState } from '../src/state-file.ts'

const vol = <T,>(value: T): Volatile<T> => ({ get: () => value })

function evalConfig(workspace: string, overrides: Record<string, unknown> = {}) {
  return {
    workspace,
    host: vol('npu'), port: vol(22), username: vol('canness'),
    privateKeyPath: vol(''), passwordEnv: vol('CANNNESS_SSH_PASSWORD'),
    allowUnpinnedSsh: vol(true),
    inbox: vol('/in'), outbox: vol('/out'), timeoutSec: vol(0), pollIntervalMs: vol(1),
    maxIterations: vol(10), maxCompileRetries: vol(3), negativeStreakLimit: vol(3), convergenceThreshold: vol(0.05),
    ...overrides,
  }
}

function fakeCtx(credentials?: { resolve: (ref: string) => Promise<{ value: string } | undefined> }) {
  const tools: { name: string; execute: (args: Record<string, unknown>) => Promise<unknown> }[] = []
  const listeners: { event: string; fn: Function }[] = []
  return {
    tools: { register(tool: { name: string; execute: (args: Record<string, unknown>) => Promise<unknown> }) { tools.push(tool) } },
    on(event: string, fn: Function) { listeners.push({ event, fn }) },
    get(name: string) { return name === 'credentials' ? credentials : undefined },
    toolsRegistered: tools,
    listeners,
  }
}

test('registers a tcp probe command when the commands service is present', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'canness-plugin-'))
  const dials: Array<{ host: string; port: number }> = []
  let definition: { name: string; handler: (invocation: { rawInput: string }) => Promise<{ kind: string; text?: string }> } | undefined
  const ctx = {
    tools: { register() {} },
    get(name: string) {
      if (name !== 'commands') return undefined
      return {
        register(def: typeof definition) {
          definition = def
          return () => {}
        },
      }
    },
    effect(run: () => () => void) { run() },
  }
  evalPlugin.apply(ctx as never, evalConfig(workspace), async () => {
    throw new Error('evaluation connect is not used by the probe')
  }, async (host, port) => {
    dials.push({ host, port })
    if (host === 'down') throw new Error('connect ECONNREFUSED')
  })
  expect(definition?.name).toBe('canness-probe')
  await expect(definition!.handler({ rawInput: ' npu 2222' })).resolves.toEqual({ kind: 'success', text: 'reachable' })
  expect(dials).toEqual([{ host: 'npu', port: 2222 }])
  await expect(definition!.handler({ rawInput: 'down 22' })).resolves.toMatchObject({ kind: 'error', text: 'unreachable:connect ECONNREFUSED' })
  await expect(definition!.handler({ rawInput: '   ' })).resolves.toEqual({ kind: 'error', text: 'empty-host' })
})

test('registers the eval tools by name and the two loop listeners', () => {
  const workspace = mkdtempSync(join(tmpdir(), 'canness-plugin-'))
  const kb = fakeCtx()
  knowledge.apply(kb as never, { kbRoot: new URL('../knowledge_base/', import.meta.url).pathname })
  const gen = fakeCtx()
  generator.apply(gen as never, { workspace })
  const ev = fakeCtx()
  evalPlugin.apply(ev as never, evalConfig(workspace, { host: vol(''), inbox: vol('/tmp/canness/inbox'), outbox: vol('/tmp/canness/outbox'), timeoutSec: vol(1800), pollIntervalMs: vol(2000) }))
  const lp = fakeCtx()
  loop.apply(lp as never, {
    workspace, maxIterations: 10, maxCompileRetries: 3, negativeStreakLimit: 3, convergenceThreshold: 0.05,
  })
  expect(kb.toolsRegistered.map(tool => tool.name)).toEqual(['kb_search'])
  expect(gen.toolsRegistered.map(tool => tool.name)).toEqual(expect.arrayContaining([
    'submit_spec', 'write_operator', 'build_test_package', 'write_package_file',
  ]))
  // The eval tool set may grow (fetch_remote_file); assert membership, not an exact array.
  expect(ev.toolsRegistered.map(tool => tool.name)).toEqual(expect.arrayContaining(['run_evaluation', 'fetch_remote_file']))
  expect(lp.listeners.map(item => item.event)).toEqual(['agent/pre-step', 'agent/turn-stopping'])
})

test('direct SSH requires a trusted pin unless the user explicitly allows unpinned SSH', async () => {
  const pkg = readyPackage()
  const ctx = fakeCtx()
  let fingerprint = ''
  const dialed: Array<string | undefined> = []
  const remote = new MemoryRemote()
  remote.execHandler = () => ({ code: 0, stdout: '{"ready":true}', stderr: '' })
  evalPlugin.apply(ctx as never, evalConfig(pkg.workspace, {
    privateKeyPath: vol(keyFile(pkg.workspace)), allowUnpinnedSsh: vol(false),
    hostFingerprint: { get: () => fingerprint },
    sshTopology: vol('forwarded'),
  }), async opts => { dialed.push(opts.hostFingerprint); return remote })
  const check = ctx.toolsRegistered.find(tool => tool.name === 'preflight_evaluation')!
  await expect(check.execute({ remote: true })).resolves.toMatchObject({
    remote: { ssh: 'unavailable', summary: expect.stringContaining('hostFingerprint') },
  })
  expect(dialed).toEqual([])
  fingerprint = 'SHA256:' + 'A'.repeat(43)
  await expect(check.execute({ remote: true })).resolves.toMatchObject({
    remote: { ssh: 'connected', topology: 'forwarded', hostKeyPolicy: 'pinned', hostFingerprint: fingerprint },
  })
  expect(dialed).toEqual([fingerprint])
})

test('mounting another eval instance for the same workspace reuses the shared services', () => {
  const workspace = mkdtempSync(join(tmpdir(), 'canness-plugin-'))
  const services = new Map<string, unknown>()
  const ctx = {
    ...fakeCtx(),
    get: (name: string) => services.get(name),
    provide(name: string, value: unknown) {
      if (services.has(name)) throw new Error(`duplicate service ${name}`)
      services.set(name, value)
    },
  }
  evalPlugin.apply(ctx as never, evalConfig(workspace))
  const first = [...services.values()]
  evalPlugin.apply(ctx as never, evalConfig(workspace))
  expect(first).toHaveLength(2)
  expect([...services.values()]).toEqual(first)
})

test('submit_spec rejects the first missing field and writes no state', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'canness-plugin-'))
  const gen = fakeCtx()
  generator.apply(gen as never, { workspace })
  const submit = gen.toolsRegistered.find(tool => tool.name === 'submit_spec')!
  await expect(submit.execute({ spec: { operator_name: 'Add' } })).rejects.toThrow('missing performance_target.metric')
  expect(existsSync(join(workspace, '.canness', 'state.json'))).toBe(false)
})

test('repair_package re-signs the package and refreshes the cached state hash', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'canness-plugin-'))
  const gen = fakeCtx()
  generator.apply(gen as never, { workspace })
  const spec = parseSpec({
    operator_name: 'Add', operator_type: 'elementwise',
    input_specs: [{ name: 'x', shape: ['16'], dtype: 'float16' }],
    output_specs: [{ name: 'y', shape: ['16'], dtype: 'float16' }],
    target_platform: { chip: 'Ascend910B2' }, performance_target: { metric: 'kernel_time', target_us: 50 },
  })
  writeOperator(workspace, 'gen-01234567', {
    kernel: 'extern "C" __global__ __aicore__ void canness_kernel(GM_ADDR x, GM_ADDR y, GM_ADDR tiling) { GET_TILING_DATA(t, tiling); }',
    host: '', api: '', plugin: '',
  })
  const pkg = buildTestPackage(workspace, 'gen-01234567', spec)
  const stateFile = join(workspace, '.canness', 'state.json')
  saveState(stateFile, { ...emptyState(), generationId: 'gen-01234567' })
  const repair = gen.toolsRegistered.find(tool => tool.name === 'repair_package')!
  const value = await repair.execute({ drop: ['.contract-selfcheck'] }) as { packageHash: string }
  expect(existsSync(join(pkg, '.contract-selfcheck'))).toBe(false)
  const state = loadState(stateFile)
  expect(state.packageHash).toBe(value.packageHash)
  expect(state.pendingStage).toBe('run_evaluation')
})

test('run_evaluation with an empty host does not throw and reports ssh host is empty', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'canness-plugin-'))
  const ev = fakeCtx()
  let connected = false
  evalPlugin.apply(ev as never, evalConfig(workspace, { host: vol(''), timeoutSec: vol(1) }),
    async () => { connected = true; throw new Error('connected') })
  const tool = ev.toolsRegistered[0]!
  const value = await tool.execute({})
  expect(value).toMatchObject({ status: 'error', summary: 'ssh host is empty' })
  expect(connected).toBe(false)
})

const policy: PolicyConfig = {
  maxIterations: 10,
  maxCompileRetries: 3,
  negativeStreakLimit: 3,
  convergenceThreshold: 0.05,
}

function failReport(status: EvalReport['status']): EvalReport {
  return {
    generationId: 'gen-0123abcd',
    status,
    compile: { ok: false, log: 'err' },
    correctness: { ok: false, maxRelativeError: null },
    performance: { kernelTimeUs: null, targetUs: 150 },
    analysis: null,
    summary: 'cmake',
  }
}

function readyPackage(): { workspace: string; generationId: string } {
  const workspace = mkdtempSync(join(tmpdir(), 'canness-plugin-'))
  const generationId = 'gen-0123abcd'
  saveState(join(workspace, '.canness', 'state.json'), { ...emptyState(), generationId })
  mkdirSync(join(workspace, 'packages', generationId), { recursive: true })
  writeFileSync(join(workspace, 'packages', generationId, 'manifest.json'), '{}')
  writeFileSync(join(workspace, 'id_key'), 'KEY')
  return { workspace, generationId }
}

function evaluationResultPath(generationId: string): RegExp {
  return new RegExp(`^/out/${generationId}/attempt-[a-f0-9-]+/${generationId}/results\\.json$`, 'u')
}

function trackedRemote(events: string[], upload?: () => Promise<void>): { files: RemoteHost; remote: MemoryRemote } {
  const remote = new MemoryRemote()
  const files: RemoteHost = {
    async uploadDir(local, dir) {
      events.push('upload')
      if (upload) await upload()
      await remote.uploadDir(local, dir)
    },
    async readFile(path) {
      events.push('read')
      return remote.readFile(path)
    },
    async removeFile(path) {
      events.push('remove')
      await remote.removeFile(path)
    },
    async close() {
      events.push('close')
    },
    // Bootstrap operations stay out of `events`; `remote.execCalls` inspects them.
    async mkdirp(dir) { await remote.mkdirp(dir) },
    async put(local, path) { await remote.put(local, path) },
    async stat(path) { return remote.stat(path) },
    async exec(command) { return remote.exec(command) },
  }
  return { files, remote }
}

test('reviewed delivery survives reloading, guards export, and checks the exact submitted source', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'canness-workflow-'))
  const remote = new MemoryRemote()
  const ctx = fakeCtx()
  generator.apply(ctx as never, { workspace })
  evalPlugin.apply(ctx as never, evalConfig(workspace, { privateKeyPath: vol(keyFile(workspace)) }), async () => remote)
  const call = (name: string, args = {}) => ctx.toolsRegistered.find(t => t.name === name)!.execute(args)
  const step = (action: string, note?: string) => call('operator_workflow', note ? { action, note } : { action })
  expect(await step('status')).toEqual({ enabled: false })
  const spec = {
    operator_name: 'Copy', operator_type: 'elementwise',
    input_specs: [{ name: 'x', shape: ['16'], dtype: 'float16' }],
    output_specs: [{ name: 'y', shape: ['16'], dtype: 'float16' }],
    target_platform: { chip: 'Ascend910B2' }, performance_target: { metric: 'kernel_time', target_us: 50 },
  }
  const { generationId } = await call('submit_spec', { spec }) as { generationId: string }
  expect(await step('start')).toMatchObject({ next: ['design', 'blackbox'] })
  await step('blackbox', 'identity with zeros and negative values')
  await step('design', 'copy one block')
  writeOperator(workspace, generationId, {
    kernel: 'extern "C" __global__ __aicore__ void canness_kernel(GM_ADDR x, GM_ADDR y, GM_ADDR tiling) { GET_TILING_DATA(t, tiling); }',
    host: '', api: '', plugin: '',
  })
  writeFileSync(join(workspace, 'operators', generationId, 'golden.h'), '// mock reference')
  await call('build_test_package')
  await step('freeze')
  await expect(call('run_evaluation')).rejects.toThrow(/whitebox/)
  await step('whitebox', 'one tile')
  await expect(call('export_submission')).rejects.toThrow(/Review/)
  remote.appearOnRead(evaluationResultPath(generationId), Buffer.from(JSON.stringify({
    ...failReport('pass'), generationId, compile: { ok: true, log: '' },
    correctness: { ok: true, maxRelativeError: 0 }, performance: { kernelTimeUs: 1, targetUs: 50 },
  })), 1)
  expect(await call('run_evaluation')).toMatchObject({ status: 'pass' })
  await step('review', 'checked all evidence')
  const { sourceDir } = await call('export_submission', { callable: 'copy_op' }) as { sourceDir: string }
  expect(await step('status')).toMatchObject({ done: false, next: ['validate_submission'] })
  await expect(call('validate_submission', { source_dir: sourceDir })).rejects.toThrow(/test_script/)
  remote.execHandler = () => ({ code: 0, stderr: '', stdout: 'CANNESS_SUBMISSION_REPORT {"status":"validated"}\n' })
  await call('validate_submission', { source_dir: sourceDir, test_script: 'print("independent comparator")' })
  expect(await step('status')).toMatchObject({ done: true, next: [] })
  const dashboard = await step('dashboard') as { path: string }
  expect(readFileSync(dashboard.path, 'utf8')).toContain('checked all evidence')
  writeFileSync(join(sourceDir, 'build.sh'), 'changed')
  expect(await step('status')).toMatchObject({ done: false, next: ['export_submission'] })
  writeFileSync(join(workspace, 'operators', generationId, 'golden.h'), '// new reference')
  await call('build_test_package')
  await expect(call('run_evaluation')).rejects.toThrow(/baseline changed/)
  await expect(step('rebaseline')).rejects.toThrow(/reason/)
  expect(await step('rebaseline', 'independent reference corrected')).toMatchObject({ next: ['whitebox'], ranking: [] })
  await step('disable', 'legacy mode')
  expect(await step('status')).toMatchObject({ enabled: false })
})

test('run_evaluation claims the task for the calling session and owes exactly one retry', async () => {
  const ready = readyPackage()
  const remote = trackedRemote([])
  remote.remote.appearOnRead(evaluationResultPath(ready.generationId), Buffer.from(JSON.stringify({
    generationId: ready.generationId,
    status: 'compile_fail',
    compile: { ok: false, log: 'error: x' },
    correctness: { ok: false, maxRelativeError: null },
    performance: { kernelTimeUs: null, targetUs: 150 },
    summary: 'failed compile',
  })), 1)
  const ctx = fakeCtx()
  evalPlugin.apply(ctx as never, evalConfig(ready.workspace, { privateKeyPath: vol(join(ready.workspace, 'id_key')) }),
    async () => remote.files)
  const statePath = join(ready.workspace, '.canness', 'state.json')
  // Start from the state readyPackage() wrote (it owns the generation) and only
  // clear the ownership fields this test is about.
  const before = JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, unknown>
  saveState(statePath, { ...before, ownerSessionId: null, pendingSteer: false } as never)

  const result = await ctx.toolsRegistered[0]!.execute({}, { agent: { session: { id: 'session-a' } } })

  expect(result).toMatchObject({ diagnosis: { category: 'compile', skill: 'ascendc-compile-debug' } })
  expect(enhancementBlock(loadState(statePath), { maxIterations: 10, maxCompileRetries: 3, negativeStreakLimit: 3, convergenceThreshold: 0.05 }))
    .toContain('ascendc-compile-debug')
  const state = JSON.parse(readFileSync(statePath, 'utf8')) as { ownerSessionId?: string, pendingSteer?: boolean }
  expect(state.ownerSessionId).toBe('session-a')
  expect(state.pendingSteer).toBe(true)

  // A second session must not steal this task or consume its budget.
  expect(await ctx.toolsRegistered[0]!.execute({ force: true }, { agent: { session: { id: 'session-b' } } }))
    .toMatchObject({ blockedBy: 'ownership', ownerSession: 'session-a', pendingStage: null })
  const taken = loadState(statePath)
  expect(taken.ownerSessionId).toBe('session-a')
  expect(taken.lastBlocked).toMatchObject({ blockedBy: 'ownership', session: 'session-b' })
})

test('unchanged package reuses the report without SSH; changed code and force run again', async () => {
  const ready = readyPackage()
  const statePath = join(ready.workspace, '.canness', 'state.json')
  const packageDir = join(ready.workspace, 'packages', ready.generationId)
  writeFileSync(join(packageDir, 'op_kernel.cpp'), 'first')
  const remote = new MemoryRemote()
  const resultPath = evaluationResultPath(ready.generationId)
  remote.appearOnRead(resultPath, Buffer.from(JSON.stringify({
    ...failReport('perf_fail'),
    runRecord: { timestamp: '2026-11-06T10:00:00+0800', host: 'npu', params: {}, toolchain: 'CANN', durationMs: 1 },
  })), 1)
  let connections = 0
  const ctx = fakeCtx()
  evalPlugin.apply(ctx as never, evalConfig(ready.workspace, { privateKeyPath: vol(join(ready.workspace, 'id_key')) }),
    async () => { connections += 1; return remote })
  const tool = ctx.toolsRegistered[0]!
  const first = tool.execute({})
  await expect(tool.execute({})).rejects.toThrow(/already being evaluated/)
  const firstValue = await first as { resultsPath: string }
  expect(connections).toBe(1)
  const valid = loadState(statePath).validIterations
  const duplicate = await tool.execute({}) as EvalReport
  expect(duplicate).toMatchObject({ status: 'perf_fail', duplicate: true, resultsPath: firstValue.resultsPath })
  expect(connections).toBe(1)
  expect(loadState(statePath)).toMatchObject({ validIterations: valid, pendingSteer: false })
  writeFileSync(join(packageDir, 'op_kernel.cpp'), 'second')
  await tool.execute({})
  expect(connections).toBe(2)
  const forced = await tool.execute({ force: true }) as EvalReport
  expect(connections).toBe(3)
  expect(forced.runRecord?.params.forced).toBe(true)
})

test('run_evaluation closes after a finished attempt and after an upload failure', async () => {
  const finishedEvents: string[] = []
  const finished = readyPackage()
  const finishedRemote = trackedRemote(finishedEvents)
  const resultPath = evaluationResultPath(finished.generationId)
  finishedRemote.remote.appearOnRead(resultPath, Buffer.from(JSON.stringify({
    generationId: finished.generationId,
    status: 'compile_fail',
    compile: { ok: false, log: 'error: x' },
    correctness: { ok: false, maxRelativeError: null },
    performance: { kernelTimeUs: null, targetUs: 150 },
    summary: 'failed compile',
  })), 1)
  const finishedCtx = fakeCtx()
  evalPlugin.apply(finishedCtx as never, evalConfig(finished.workspace, { privateKeyPath: vol(join(finished.workspace, 'id_key')) }),
    async () => finishedRemote.files)
  const finishedValue = await finishedCtx.toolsRegistered[0]!.execute({})
  expect(finishedValue).toMatchObject({ status: 'compile_fail', summary: 'failed compile' })
  // The final remove drops the per-run runner script before the connection closes.
  expect(finishedEvents).toEqual(['upload', 'read', 'remove', 'close'])

  const failedEvents: string[] = []
  const failed = readyPackage()
  const failedRemote = trackedRemote(failedEvents, async () => { throw new Error('upload failed') })
  const failedCtx = fakeCtx()
  evalPlugin.apply(failedCtx as never, evalConfig(failed.workspace, { privateKeyPath: vol(join(failed.workspace, 'id_key')) }),
    async () => failedRemote.files)
  await expect(failedCtx.toolsRegistered[0]!.execute({})).resolves.toMatchObject({
    pendingStage: 'run_evaluation', status: 'error', summary: expect.stringContaining('upload failed'),
  })
  expect(failedEvents).toEqual(['upload', 'close'])
})

test('run_evaluation closes after a poll timeout and does not connect when already stopped', async () => {
  const timeoutEvents: string[] = []
  const timed = readyPackage()
  const timedRemote = trackedRemote(timeoutEvents)
  const timeoutCtx = fakeCtx()
  evalPlugin.apply(timeoutCtx as never, evalConfig(timed.workspace, { privateKeyPath: vol(join(timed.workspace, 'id_key')) }),
    async () => timedRemote.files)
  const timedOut = await timeoutCtx.toolsRegistered[0]!.execute({})
  expect(timedOut).toMatchObject({ status: 'timeout' })
  // The runner's own read still happens. A zero poll budget must not start another read that can hang.
  expect(timeoutEvents).toEqual(['upload', 'read', 'remove', 'close'])

  const stoppedEvents: string[] = []
  const stopped = readyPackage()
  saveState(join(stopped.workspace, '.canness', 'state.json'), {
    ...emptyState(), generationId: stopped.generationId, timeouts: 2,
  })
  const stoppedCtx = fakeCtx()
  evalPlugin.apply(stoppedCtx as never, evalConfig(stopped.workspace, { privateKeyPath: vol(join(stopped.workspace, 'id_key')) }),
    async () => { stoppedEvents.push('connect'); throw new Error('connected') })
  const stoppedValue = await stoppedCtx.toolsRegistered[0]!.execute({})
  expect(stoppedValue).toMatchObject({ status: 'error', summary: 'stopped: timeouts' })
  expect(stoppedEvents).toEqual([])
})

function keyFile(workspace: string): string {
  writeFileSync(join(workspace, 'id_key'), 'KEY')
  return join(workspace, 'id_key')
}

test('a runner that cannot start reports the remote stderr excerpt', async () => {
  const pkg = readyPackage()
  const remote = new MemoryRemote()
  remote.execHandler = command => command.includes('command -v python3')
    ? { code: 127, stdout: '', stderr: 'python3 not found on remote\n' }
    : { code: 0, stdout: '', stderr: '' }
  const ctx = fakeCtx()
  evalPlugin.apply(ctx as never, evalConfig(pkg.workspace, { privateKeyPath: vol(keyFile(pkg.workspace)) }),
    async () => remote)
  const value = await ctx.toolsRegistered[0]!.execute({})
  expect(value).toMatchObject({ status: 'error' })
  expect((value as { summary: string }).summary).toMatch(/^remote runner failed: /)
  expect((value as { summary: string }).summary).toContain('python3 not found on remote')
  expect(remote.execCalls.some(command => command.includes('--generation'))).toBe(true)
  expect([...remote.files.keys()]).toContainEqual(expect.stringMatching(
    new RegExp(`^/in/${pkg.generationId}/attempt-[a-f0-9-]+/${pkg.generationId}/manifest\\.json$`, 'u'),
  ))
  // The per-run runner script is removed again after the attempt.
  expect([...remote.files.keys()].some(path => path.startsWith('/runner-'))).toBe(false)
})

test('run_evaluation returns workspace, packageDir and resultsPath', async () => {
  const pkg = readyPackage()
  const remote = new MemoryRemote()
  const resultPath = evaluationResultPath(pkg.generationId)
  remote.appearOnRead(resultPath, Buffer.from(JSON.stringify({
    generationId: pkg.generationId,
    status: 'pass',
    compile: { ok: true, log: '' },
    correctness: { ok: true, maxRelativeError: 0 },
    performance: { kernelTimeUs: 30.9, targetUs: 40 },
    analysis: { source: 'msprof', bottleneck: 'memory', summary: 'csv', op: null },
    runRecord: {
      timestamp: '2026-11-05T09:00:00+0800', host: 'npu-host', params: { blockDim: 16 },
      toolchain: 'CANN 9.0.0', durationMs: 1234,
    },
    summary: 'ok',
  })), 1)
  const ctx = fakeCtx()
  evalPlugin.apply(ctx as never, evalConfig(pkg.workspace, { privateKeyPath: vol(keyFile(pkg.workspace)) }),
    async () => remote)
  const value = await ctx.toolsRegistered[0]!.execute({}) as Record<string, unknown>
  expect(value).toMatchObject({
    status: 'pass',
    workspace: pkg.workspace,
    packageDir: join(pkg.workspace, 'packages', pkg.generationId),
    resultsPath: expect.stringMatching(resultPath),
    runRecord: { host: 'npu-host', params: { blockDim: 16 }, toolchain: 'CANN 9.0.0', durationMs: 1234 },
  })
  const fetch = ctx.toolsRegistered.find(tool => tool.name === 'fetch_remote_file')!
  const downloaded = await fetch.execute({ remotePath: value.resultsPath }) as { path: string }
  expect(JSON.parse(readFileSync(downloaded.path, 'utf8'))).toMatchObject({ generationId: pkg.generationId, status: 'pass' })
})

test('an evaluation that finishes after a new generation still records its own result', async () => {
  const pkg = readyPackage()
  const currentFile = join(pkg.workspace, '.canness', 'state.json')
  const newGeneration = 'gen-98765432'
  const remote = new MemoryRemote()
  remote.execHandler = () => {
    saveState(currentFile, { ...emptyState(), generationId: newGeneration })
    return { code: 0, stdout: '', stderr: '' }
  }
  remote.appearOnRead(evaluationResultPath(pkg.generationId), Buffer.from(JSON.stringify({
    ...failReport('perf_fail'), generationId: pkg.generationId,
  })), 1)
  const ctx = fakeCtx()
  evalPlugin.apply(ctx as never, evalConfig(pkg.workspace, { privateKeyPath: vol(keyFile(pkg.workspace)) }), async () => remote)
  const result = await ctx.toolsRegistered[0]!.execute({}) as { resultsPath: string }
  expect(loadState(currentFile)).toMatchObject({ generationId: newGeneration, lastReport: null, pendingSteer: false, validIterations: 0 })
  const archived = join(pkg.workspace, '.canness', 'generations', pkg.generationId, 'state.json')
  expect(loadState(archived)).toMatchObject({
    generationId: pkg.generationId, lastReport: { status: 'perf_fail' }, lastResultsPath: result.resultsPath, validIterations: 1,
  })
})

test('device unavailability allows a same-package retry without spending an iteration', async () => {
  const pkg = readyPackage()
  const stateFile = join(pkg.workspace, '.canness', 'state.json')
  const remote = new MemoryRemote()
  let attempts = 0
  remote.execHandler = command => {
    const outbox = command.match(/--outbox '([^']+)'/u)?.[1]
    if (!outbox) return { code: 0, stdout: '', stderr: '' }
    attempts++
    const report = {
      ...failReport(attempts === 1 ? 'error' : 'pass'), generationId: pkg.generationId,
      ...(attempts === 1 ? { runRecord: {
        timestamp: '2026-11-27T00:00:00Z', host: 'test', toolchain: 'test', durationMs: 1,
        params: { failureKind: 'device_unavailable' },
      } } : {
        compile: { ok: true, log: '' },
        correctness: { ok: true, maxRelativeError: 0 },
        performance: { kernelTimeUs: 10, targetUs: 50 },
      }),
    }
    remote.files.set(`${outbox}/${pkg.generationId}/results.json`, Buffer.from(JSON.stringify(report)))
    return { code: 0, stdout: '', stderr: '' }
  }
  const ctx = fakeCtx()
  evalPlugin.apply(ctx as never, evalConfig(pkg.workspace, { privateKeyPath: vol(keyFile(pkg.workspace)) }), async () => remote)
  const run = ctx.toolsRegistered[0]!
  expect(await run.execute({})).toMatchObject({ status: 'error', pendingStage: 'run_evaluation' })
  expect(loadState(stateFile).validIterations).toBe(0)
  expect(loadState(stateFile).infrastructureStreak).toBe(1)
  expect(shouldSteer(loadState(stateFile), policy)).toBe(false)
  expect(await run.execute({})).toMatchObject({ status: 'pass' })
  expect(loadState(stateFile).validIterations).toBe(1)
  expect(attempts).toBe(2)
})

test('required submission does not stop on a kernel pass until the export is validated', async () => {
  const pkg = readyPackage()
  const stateFile = join(pkg.workspace, '.canness', 'state.json')
  const remote = new MemoryRemote()
  remote.appearOnRead(evaluationResultPath(pkg.generationId), Buffer.from(JSON.stringify({
    ...failReport('pass'), generationId: pkg.generationId,
    compile: { ok: true, log: '' },
    correctness: { ok: true, maxRelativeError: 0 }, performance: { kernelTimeUs: 1, targetUs: 2 },
  })), 1)
  const ctx = fakeCtx()
  evalPlugin.apply(ctx as never, evalConfig(pkg.workspace, { privateKeyPath: vol(keyFile(pkg.workspace)) }), async () => remote)
  const run = ctx.toolsRegistered[0]!
  expect(await run.execute({ require_submission: true })).toMatchObject({ status: 'pass', submission: { status: 'not_exported' }, diagnosis: { skill: 'submission-debug' } })
  const state = loadState(stateFile)
  const policy = { maxIterations: 10, maxCompileRetries: 3, negativeStreakLimit: 3, convergenceThreshold: 0.05 }
  expect(shouldSteer(state, policy)).toBe(true)
  expect(stopReason(state, policy)).toBeNull()
  expect(enhancementBlock(state, policy)).toContain('not_exported')

  const source = join(pkg.workspace, 'exported')
  mkdirSync(source)
  const build = '#!/bin/bash\n'
  writeFileSync(join(source, 'build.sh'), build)
  writeFileSync(join(source, 'provenance.json'), JSON.stringify({
    generationId: pkg.generationId, packageHash: packageHash(join(pkg.workspace, 'packages', pkg.generationId)),
    files: { 'build.sh': sha256(build) },
  }))
  let status = 'failed'
  remote.execHandler = () => ({
    code: 0, stderr: '', stdout: `CANNESS_SUBMISSION_REPORT {"status":"${status}","reason":"wheel verdict"}\n`,
  })
  const args = { submission: { source_dir: 'exported' } }
  expect(await run.execute(args)).toMatchObject({ duplicate: true, submission: { status: 'failed' } })
  expect(enhancementBlock(loadState(stateFile), policy)).toContain('wheel verdict')
  status = 'validated'
  expect(await run.execute(args)).toMatchObject({ duplicate: true, submission: { status: 'validated' } })
  expect(stopReason(loadState(stateFile), policy)).toBe('targetMet')
  expect(await run.execute({})).toMatchObject({ duplicate: true, submission: { status: 'validated' } })
  expect(stopReason(loadState(stateFile), policy)).toBe('targetMet')
  const latestExport = join(pkg.workspace, 'submissions', `${pkg.generationId}-new`, 'source')
  mkdirSync(latestExport, { recursive: true })
  const revisedBuild = build + '# changed export\n'
  writeFileSync(join(latestExport, 'build.sh'), revisedBuild)
  writeFileSync(join(latestExport, 'provenance.json'), JSON.stringify({
    generationId: pkg.generationId, packageHash: packageHash(join(pkg.workspace, 'packages', pkg.generationId)),
    files: { 'build.sh': sha256(revisedBuild) },
  }))
  status = 'failed'
  expect(await run.execute({})).toMatchObject({ duplicate: true, submission: { status: 'failed', auto: true } })
  expect(stopReason(loadState(stateFile), policy)).toBeNull()
  expect(loadState(stateFile).validIterations).toBe(1)
})

test('a completed kernel report is durable while submission validation is still running', async () => {
  const pkg = readyPackage()
  const stateFile = join(pkg.workspace, '.canness', 'state.json')
  const source = join(pkg.workspace, 'exported')
  mkdirSync(source)
  writeFileSync(join(source, 'build.sh'), '#!/bin/bash\n')
  writeFileSync(join(source, 'provenance.json'), JSON.stringify({
    generationId: pkg.generationId, packageHash: packageHash(join(pkg.workspace, 'packages', pkg.generationId)),
    files: { 'build.sh': sha256('#!/bin/bash\n') },
  }))
  const started = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const remote = new MemoryRemote()
  remote.execHandler = async command => {
    if (command.includes('validate_submission.py')) {
      started.resolve()
      await finish.promise
      return { code: 0, stdout: 'CANNESS_SUBMISSION_REPORT {"status":"validated"}\n', stderr: '' }
    }
    return { code: 0, stdout: '', stderr: '' }
  }
  remote.appearOnRead(evaluationResultPath(pkg.generationId), Buffer.from(JSON.stringify({
    ...failReport('pass'), generationId: pkg.generationId,
    compile: { ok: true, log: '' },
    correctness: { ok: true, maxRelativeError: 0 }, performance: { kernelTimeUs: 1, targetUs: 2 },
  })), 1)
  const ctx = fakeCtx()
  evalPlugin.apply(ctx as never, evalConfig(pkg.workspace, { privateKeyPath: vol(keyFile(pkg.workspace)) }), async () => remote)
  const run = ctx.toolsRegistered[0]!.execute({ require_submission: true, submission: { source_dir: 'exported' } })
  await started.promise
  try {
    expect(loadState(stateFile)).toMatchObject({
      lastReport: { status: 'pass' }, validIterations: 1, pendingStage: null, lastSubmission: { status: 'pending' },
    })
  } finally {
    finish.resolve()
    await run
  }
})

test('an explicitly requested submission check attaches to the matching evaluation without spending another iteration', async () => {
  const pkg = readyPackage()
  const stateFile = join(pkg.workspace, '.canness', 'state.json')
  const source = join(pkg.workspace, 'exported')
  mkdirSync(source)
  const body = '#!/bin/bash\n'
  writeFileSync(join(source, 'build.sh'), body)
  const provenance = {
    generationId: pkg.generationId,
    packageHash: 'wrong-hash',
    files: { 'build.sh': sha256(body) },
  }
  writeFileSync(join(source, 'provenance.json'), JSON.stringify(provenance))
  const remote = new MemoryRemote()
  let validations = 0
  remote.execHandler = command => {
    if (command.includes('validate_submission.py')) {
      validations++
      return { code: 0, stdout: 'CANNESS_SUBMISSION_REPORT {"status":"installed","correctness":"unverified"}\n', stderr: '' }
    }
    return { code: 0, stdout: '', stderr: '' }
  }
  remote.appearOnRead(evaluationResultPath(pkg.generationId), Buffer.from(JSON.stringify({
    ...failReport('perf_fail'),
    compile: { ok: true, log: '' },
    correctness: { ok: true, maxRelativeError: 0 },
    performance: { kernelTimeUs: 200, targetUs: 150 },
  })), 1)
  const ctx = fakeCtx()
  evalPlugin.apply(ctx as never, evalConfig(pkg.workspace, { privateKeyPath: vol(keyFile(pkg.workspace)) }), async () => remote)
  const run = ctx.toolsRegistered[0]!
  const args = { submission: { source_dir: 'exported' } }
  await expect(run.execute(args)).rejects.toThrow(/same generation and package hash/)
  expect(remote.execCalls).toEqual([])
  provenance.packageHash = packageHash(join(pkg.workspace, 'packages', pkg.generationId))
  writeFileSync(join(source, 'provenance.json'), JSON.stringify(provenance))
  const outcome = await run.execute(args)
  expect(outcome).toMatchObject({ status: 'perf_fail', submission: { status: 'installed', correctness: 'unverified' } })
  expect(await run.execute(args)).toMatchObject({ duplicate: true, submission: { status: 'installed' } })
  expect(validations).toBe(2)
  expect(loadState(stateFile).validIterations).toBe(1)
})

test('fetch_remote_file copies a remote file into the workspace', async () => {
  const pkg = readyPackage()
  const remote = new MemoryRemote()
  remote.files.set('/out/gen-0123abcd/op_summary_0.csv', Buffer.from('Task Duration(us)\n30.9\n'))
  remote.files.set('/in/gen-0123abcd/runner.log', Buffer.from('log\n'))
  const ctx = fakeCtx()
  evalPlugin.apply(ctx as never, evalConfig(pkg.workspace, { privateKeyPath: vol(keyFile(pkg.workspace)) }),
    async () => remote)
  const fetch = ctx.toolsRegistered.find(tool => tool.name === 'fetch_remote_file')!
  const value = await fetch.execute({
    remotePath: '/out/gen-0123abcd/op_summary_0.csv',
    localPath: 'results/op_summary_0.csv',
  }) as { path: string; bytes: number }
  expect(value.bytes).toBe(Buffer.byteLength('Task Duration(us)\n30.9\n'))
  expect(readFileSync(value.path, 'utf8')).toBe('Task Duration(us)\n30.9\n')
  // The current generation's inbox is readable too.
  await expect(fetch.execute({
    remotePath: '/in/gen-0123abcd/runner.log', localPath: 'results/runner.log',
  })).resolves.toMatchObject({ bytes: 4 })
  await expect(fetch.execute({ remotePath: '/out/gen-0123abcd/missing.csv' })).rejects.toThrow('remote file not found')
  await expect(fetch.execute({ remotePath: '/out/x', localPath: '../escape.csv' })).rejects.toThrow('inside the workspace')
})

test('fetch_remote_file rejects non-absolute and out-of-tree remote paths', async () => {
  const pkg = readyPackage()
  const remote = new MemoryRemote()
  remote.files.set('/etc/passwd', Buffer.from('root'))
  remote.files.set('/out/gen-0123abcd/op_summary_0.csv', Buffer.from('csv'))
  const ctx = fakeCtx()
  evalPlugin.apply(ctx as never, evalConfig(pkg.workspace, { privateKeyPath: vol(keyFile(pkg.workspace)) }),
    async () => remote)
  const fetch = ctx.toolsRegistered.find(tool => tool.name === 'fetch_remote_file')!
  await expect(fetch.execute({ remotePath: '../../etc/passwd' })).rejects.toThrow('absolute POSIX path')
  await expect(fetch.execute({ remotePath: '~/.ssh/id_rsa' })).rejects.toThrow('absolute POSIX path')
  await expect(fetch.execute({ remotePath: '/etc/passwd' })).rejects.toThrow('outside the allowed remote directories')
  await expect(fetch.execute({ remotePath: '/in/gen-0123abcd/../../../etc/passwd' }))
    .rejects.toThrow('outside the allowed remote directories')
  await expect(fetch.execute({ remotePath: '/in/other-generation/log.txt' }))
    .rejects.toThrow('outside the allowed remote directories')
})

test('the private key wins over a stored password', async () => {
  const pkg = readyPackage()
  const connected: unknown[] = []
  const ctx = fakeCtx({ resolve: async () => ({ value: 'pw' }) })
  evalPlugin.apply(ctx as never, evalConfig(pkg.workspace, { privateKeyPath: vol(keyFile(pkg.workspace)) }),
    async opts => { connected.push(opts); return trackedRemote([]).files })
  await ctx.toolsRegistered[0]!.execute({})
  expect(connected[0]).toMatchObject({ privateKey: 'KEY' })
  expect((connected[0] as Record<string, unknown>).password).toBeUndefined()
})

test('a stored password is used when no key path is configured', async () => {
  const pkg = readyPackage()
  const refs: string[] = []
  const connected: unknown[] = []
  const ctx = fakeCtx({ resolve: async ref => { refs.push(String(ref)); return { value: 'pw' } } })
  evalPlugin.apply(ctx as never, evalConfig(pkg.workspace, { privateKeyPath: vol('') }),
    async opts => { connected.push(opts); return trackedRemote([]).files })
  await ctx.toolsRegistered[0]!.execute({})
  expect(refs).toEqual(['CANNNESS_SSH_PASSWORD'])
  expect(connected[0]).toMatchObject({ password: 'pw' })
  expect((connected[0] as Record<string, unknown>).privateKey).toBeUndefined()
})

test('both credentials missing reports ssh credentials missing without connecting', async () => {
  const pkg = readyPackage()
  let connected = false
  const ctx = fakeCtx({ resolve: async () => undefined })
  evalPlugin.apply(ctx as never, evalConfig(pkg.workspace, { privateKeyPath: vol('') }),
    async () => { connected = true; throw new Error('connected') })
  const value = await ctx.toolsRegistered[0]!.execute({})
  expect(value).toMatchObject({ status: 'error', summary: expect.stringContaining('CANNNESS_SSH_PASSWORD') })
  expect(connected).toBe(false)
})

test('an absent credentials service degrades to the missing-credentials report', async () => {
  const pkg = readyPackage()
  const ctx = fakeCtx()
  evalPlugin.apply(ctx as never, evalConfig(pkg.workspace, { privateKeyPath: vol('') }),
    async () => { throw new Error('connected') })
  const value = await ctx.toolsRegistered[0]!.execute({})
  expect(value).toMatchObject({ status: 'error', summary: expect.stringContaining('ssh credentials missing') })
})

test('a connect failure becomes an error report carrying the reason', async () => {
  const pkg = readyPackage()
  const ctx = fakeCtx()
  evalPlugin.apply(ctx as never, evalConfig(pkg.workspace, { privateKeyPath: vol(keyFile(pkg.workspace)) }),
    async () => { throw new Error('All configured authentication methods failed') })
  const value = await ctx.toolsRegistered[0]!.execute({})
  expect(value).toMatchObject({ status: 'error' })
  expect((value as { summary: string }).summary).toContain('All configured authentication methods failed')
})

test('passwordEnv names the resolved reference', async () => {
  const pkg = readyPackage()
  const refs: string[] = []
  const ctx = fakeCtx({ resolve: async ref => { refs.push(String(ref)); return { value: 'pw' } } })
  evalPlugin.apply(ctx as never, evalConfig(pkg.workspace, { privateKeyPath: vol(''), passwordEnv: vol('CUSTOM_SSH_REF') }),
    async () => trackedRemote([]).files)
  await ctx.toolsRegistered[0]!.execute({})
  expect(refs).toEqual(['CUSTOM_SSH_REF'])
})

test('a down CANNLab tunnel is reported before any SSH connection', async () => {
  const pkg = readyPackage()
  let connected = false
  const ctx = fakeCtx()
  evalPlugin.apply(ctx as never, evalConfig(pkg.workspace, { privateKeyPath: vol(keyFile(pkg.workspace)) }),
    async () => { connected = true; throw new Error('connected') },
    undefined,
    { matches: () => true, health: async () => 'down', renew: async () => false })
  const value = await ctx.toolsRegistered[0]!.execute({})
  expect(value).toMatchObject({ status: 'error' })
  expect((value as { summary: string }).summary).toContain('tunnel')
  expect(connected).toBe(false)
})

test('a live CANNLab tunnel is renewed once before connecting', async () => {
  const pkg = readyPackage()
  const events: string[] = []
  const ctx = fakeCtx()
  evalPlugin.apply(ctx as never, evalConfig(pkg.workspace, { privateKeyPath: vol(keyFile(pkg.workspace)), timeoutSec: vol(0) }),
    async () => { events.push('connect'); return trackedRemote([]).files },
    undefined,
    {
      matches: () => true,
      health: async () => 'up',
      renew: async () => { events.push('renew'); return true },
    })
  await ctx.toolsRegistered[0]!.execute({})
  expect(events).toEqual(['renew', 'connect'])
})

test('a stale CANNLab forward leaves the package ready to resume without spending budget', async () => {
  const pkg = readyPackage()
  const stateFile = join(pkg.workspace, '.canness', 'state.json')
  const remote = new MemoryRemote()
  remote.appearOnRead(evaluationResultPath(pkg.generationId), Buffer.from(JSON.stringify({
    ...failReport('perf_fail'), generationId: pkg.generationId, summary: 'evaluation ran',
  })), 1)
  let reachable = false
  const ctx = fakeCtx()
  evalPlugin.apply(ctx as never, evalConfig(pkg.workspace, {
    host: vol('127.0.0.1'), port: vol(20022), privateKeyPath: vol(keyFile(pkg.workspace)),
  }), async () => {
    if (!reachable) throw new Error('connect ECONNREFUSED')
    return remote
  }, undefined, {
    matches: () => true, health: async () => 'up', renew: async () => true,
    describeFailure: async () => 'CANNLab environment Exp is stopped (status 4). Start it in the CANNLab console.',
  })
  const run = ctx.toolsRegistered.find(tool => tool.name === 'run_evaluation')!
  const blocked = await run.execute({})
  expect(blocked).toMatchObject({
    status: 'error', pendingStage: 'run_evaluation', resultsPath: null,
    summary: expect.stringMatching(/127\.0\.0\.1:20022.*stopped.*status 4/u),
  })
  expect(loadState(stateFile)).toMatchObject({
    pendingStage: 'run_evaluation', lastEvaluatedHash: null, validIterations: 0, compileRetries: 0,
  })
  reachable = true
  await expect(run.execute({})).resolves.toMatchObject({
    status: 'perf_fail', summary: 'evaluation ran', pendingStage: null,
  })
  expect(loadState(stateFile)).toMatchObject({ pendingStage: null, validIterations: 1 })
})

test('repeated connection refusals stop before another SSH attempt', async () => {
  const pkg = readyPackage()
  let calls = 0
  const ctx = fakeCtx()
  evalPlugin.apply(ctx as never, evalConfig(pkg.workspace, {
    host: vol('127.0.0.1'), port: vol(20022), privateKeyPath: vol(keyFile(pkg.workspace)),
  }), async () => {
    calls += 1
    throw new Error('connect ECONNREFUSED')
  })
  const run = ctx.toolsRegistered.find(tool => tool.name === 'run_evaluation')!
  const first = await run.execute({})
  expect(first).toMatchObject({ status: 'error', blockedBy: 'transport' })
  expect(first).not.toHaveProperty('stopReason')
  expect(calls).toBe(3)
  const second = await run.execute({})
  expect(second).toMatchObject({ status: 'error', blockedBy: 'transport', stopReason: 'transport' })
  expect((second as { summary: string }).summary).toContain('stopped: transport')
  const afterSecond = calls
  const third = await run.execute({})
  expect(third).toMatchObject({ blockedBy: 'policy', stopReason: 'transport' })
  expect(calls).toBe(afterSecond)
})

test('a corrupt state file does not throw out of the loop listeners', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'canness-plugin-'))
  mkdirSync(join(workspace, '.canness'), { recursive: true })
  writeFileSync(join(workspace, '.canness', 'state.json'), '{')
  const lp = fakeCtx()
  loop.apply(lp as never, { workspace, ...policy })
  const stopping = lp.listeners.find(item => item.event === 'agent/turn-stopping')!
  const pre = lp.listeners.find(item => item.event === 'agent/pre-step')!
  expect(() => stopping.fn({ agent: { session: { id: 'a' }, steer() {} } })).not.toThrow()
  await expect(pre.fn({ agent: { session: { id: 'a' } } }, async () => ({ kind: 'enter', messages: [] })))
    .resolves.toMatchObject({ kind: 'enter' })
})

test('preflight validates the local package without dialing or writing a result', async () => {
  const pkg = readyPackage()
  const ctx = fakeCtx()
  let connected = false
  evalPlugin.apply(ctx as never, evalConfig(pkg.workspace), async () => {
    connected = true
    throw new Error('unexpected SSH')
  })
  const tool = ctx.toolsRegistered.find(tool => tool.name === 'preflight_evaluation')!
  await expect(tool.execute({})).resolves.toMatchObject({
    generationId: pkg.generationId, packageDir: join(pkg.workspace, 'packages', pkg.generationId),
    local: { ok: false, issues: expect.arrayContaining(['missing build.sh', 'missing run_once.sh']) },
    remote: null,
  })
  expect(connected).toBe(false)
})

test('remote preflight compares an exported portable selection with the detected architecture', async () => {
  const pkg = readyPackage()
  const source = join(pkg.workspace, 'exported')
  mkdirSync(source)
  writeFileSync(join(source, 'provenance.json'), JSON.stringify({
    targetPlatform: { mode: 'portable', selected: { soc: 'ascend950', npuArch: 'dav-3510' } },
  }))
  const remote = new MemoryRemote()
  remote.execHandler = () => ({ code: 0, stdout: '{"ready":true,"detectedSoc":"Ascend910B2"}', stderr: '' })
  const ctx = fakeCtx()
  evalPlugin.apply(ctx as never, evalConfig(pkg.workspace, { privateKeyPath: vol(keyFile(pkg.workspace)) }), async () => remote)
  const check = ctx.toolsRegistered.find(tool => tool.name === 'preflight_evaluation')!
  await expect(check.execute({ remote: true, submission_source_dir: 'exported' })).resolves.toMatchObject({
    remote: { submissionTarget: {
      ok: false, declared: { npuArch: 'dav-3510' }, detected: { npuArch: 'dav-2201' },
    } },
  })
})

test('remote preflight reads toolchain facts without uploading a package or consuming a run', async () => {
  const pkg = readyPackage()
  const remote = new MemoryRemote()
  remote.execHandler = command => {
    expect(command).toContain('--preflight')
    return {
      code: 0, stderr: '', stdout: JSON.stringify({
        ready: true, toolchain: 'CANN 9.0.0', setEnv: '/opt/cann/set_env.sh', compiler: 'bisheng', msprof: '/bin/msprof',
      }),
    }
  }
  const ctx = fakeCtx()
  evalPlugin.apply(ctx as never, evalConfig(pkg.workspace, { privateKeyPath: vol(keyFile(pkg.workspace)) }),
    async () => remote)
  const tool = ctx.toolsRegistered.find(tool => tool.name === 'preflight_evaluation')!
  await expect(tool.execute({ remote: true })).resolves.toMatchObject({
    remote: { ssh: 'connected', cann: { ready: true, toolchain: 'CANN 9.0.0' } },
  })
  expect(remote.execCalls).toHaveLength(1)
  expect(remote.files.size).toBe(0)
  expect(loadState(join(pkg.workspace, '.canness', 'state.json')).lastReport).toBeNull()
})

test('write_package_file owns golden.h and rejects every other path', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'canness-plugin-'))
  const gen = fakeCtx()
  generator.apply(gen as never, { workspace })
  const submit = gen.toolsRegistered.find(tool => tool.name === 'submit_spec')!
  const submitted = await submit.execute({
    spec: {
      operator_name: 'Add',
      operator_type: 'elementwise',
      input_specs: [{ name: 'x', shape: ['N'], dtype: 'float16' }],
      output_specs: [{ name: 'y', shape: ['N'], dtype: 'float16' }],
      target_platform: { chip: 'Ascend910B' },
      performance_target: { metric: 'kernel_time', target_us: 50 },
    },
  }) as { generationId: string }
  const write = gen.toolsRegistered.find(tool => tool.name === 'write_package_file')!
  await expect(write.execute({ path: 'golden.h', content: 'CUSTOM\n' }))
    .resolves.toMatchObject({ bytes: 7 })
  expect(readFileSync(join(workspace, 'operators', submitted.generationId, 'golden.h'), 'utf8')).toBe('CUSTOM\n')
  await expect(write.execute({ path: 'build.sh', content: 'x' })).rejects.toThrow('only accepts golden.h')
})

test('pre-step appends a retry only when an evaluation owes one and this session owns it', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'canness-plugin-'))
  const lp = fakeCtx()
  loop.apply(lp as never, { workspace, ...policy })
  const pre = lp.listeners.find(item => item.event === 'agent/pre-step')!
  const enter = async () => ({ kind: 'enter' as const, messages: [] as { content: { type: string; text: string }[] }[] })
  const owner = { agent: { session: { id: 'session-a' } } }
  const stranger = { agent: { session: { id: 'session-b' } } }
  const statePath = join(workspace, '.canness', 'state.json')

  // Stopped by policy: nothing is owed even though the session owns it.
  saveState(statePath, {
    ...emptyState(),
    ownerSessionId: 'session-a',
    pendingSteer: true,
    compileRetries: 3,
    lastReport: failReport('compile_fail'),
  })
  expect((await pre.fn(owner, enter)).messages).toHaveLength(0)

  // Owed, owned, and policy allows it: exactly one retry.
  saveState(statePath, {
    ...emptyState(),
    ownerSessionId: 'session-a',
    pendingSteer: true,
    compileRetries: 1,
    lastReport: failReport('compile_fail'),
  })
  const steered = await pre.fn(owner, enter)
  expect(steered.messages).toHaveLength(1)
  const text = steered.messages[0].content.find((block: { type: string; text?: string }) => block.type === 'text')?.text
  expect(text).toContain('compile_fail')
  expect(text).toContain('run_evaluation')

  // The retry was consumed by the injection above.
  expect((await pre.fn(owner, enter)).messages).toHaveLength(0)

  // Same state, different session: quiet, and it does not consume the retry.
  saveState(statePath, { ...emptyState(), ownerSessionId: 'session-a', pendingSteer: true, lastReport: failReport('compile_fail') })
  expect((await pre.fn(stranger, enter)).messages).toHaveLength(0)
  expect((await pre.fn(owner, enter)).messages).toHaveLength(1)

  // A state file written before ownership existed is not guessed at.
  saveState(statePath, { ...emptyState(), pendingSteer: true, lastReport: failReport('compile_fail') })
  expect((await pre.fn(owner, enter)).messages).toHaveLength(0)

  // Owed nothing (no evaluation since the last retry): quiet.
  saveState(statePath, {
    ...emptyState(),
    ownerSessionId: 'session-a',
    pendingSteer: false,
    lastReport: failReport('compile_fail'),
  })
  expect((await pre.fn(owner, enter)).messages).toHaveLength(0)
})

test('a live evaluation budget change also governs the loop without remounting', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'canness-policy-'))
  let maximum = 10
  const services = new Map<string, unknown>()
  const ctx = {
    ...fakeCtx(),
    provide(name: string, value: unknown) { services.set(name, value) },
    get(name: string) { return services.get(name) },
  }
  evalPlugin.apply(ctx as never, evalConfig(workspace, { maxIterations: { get: () => maximum } }))
  loop.apply(ctx as never, { workspace, ...policy })
  const pre = ctx.listeners.find(item => item.event === 'agent/pre-step')!
  const enter = async () => ({ kind: 'enter', messages: [] })
  const owner = { agent: { session: { id: 'session-a' } } }
  const state = join(workspace, '.canness', 'state.json')
  const pending = { ...emptyState(), ownerSessionId: 'session-a', pendingSteer: true, validIterations: 1, lastReport: failReport('perf_fail') }
  saveState(state, pending)
  expect((await pre.fn(owner, enter)).messages).toHaveLength(1)
  saveState(state, pending)
  maximum = 1
  expect((await pre.fn(owner, enter)).messages).toHaveLength(0)
})

test.each(['8.0.1', '9.2.1'])('toolkit %s derives a narrow read root from a nested setEnv', async version => {
  const pkg = readyPackage()
  const remote = new MemoryRemote()
  const toolkit = `/opt/vendor/cann-${version}`
  const header = `${toolkit}/compiler/include/kernel.h`
  remote.files.set(header, Buffer.from('header'))
  const ctx = fakeCtx()
  evalPlugin.apply(ctx as never, evalConfig(pkg.workspace, {
    privateKeyPath: vol(keyFile(pkg.workspace)), setEnv: vol(`${toolkit}/runtime/env/set_env.sh`), readRoots: vol([]),
  }), async () => remote)
  const fetch = ctx.toolsRegistered.find(tool => tool.name === 'fetch_remote_file')!
  await expect(fetch.execute({ remotePath: header })).resolves.toMatchObject({ bytes: 6 })
  await expect(fetch.execute({ remotePath: '/opt/vendor/another-install/secret' })).rejects.toThrow(/allowed/)
})

test.each(['bin/bisheng', 'version.info'])('discovers toolkit ancestors by %s as a sibling of the configured script', async marker => {
  const pkg = readyPackage()
  const remote = new MemoryRemote()
  const toolkit = '/opt/vendor/ascend-toolkit/latest'
  const header = `${toolkit}/include/kernel.h`
  remote.files.set(header, Buffer.from('header'))
  const ctx = fakeCtx()
  evalPlugin.apply(ctx as never, evalConfig(pkg.workspace, {
    privateKeyPath: vol(keyFile(pkg.workspace)), setEnv: vol(`${toolkit}/runtime/env/set_env.sh`), readRoots: vol([]),
  }), async () => remote)
  const fetch = ctx.toolsRegistered.find(tool => tool.name === 'fetch_remote_file')!
  await expect(fetch.execute({ remotePath: header })).rejects.toThrow(/no matching toolkit root/)
  remote.files.set(`${toolkit}/${marker}`, Buffer.from('toolchain marker'))
  remote.files.set('/opt/vendor/ascend-toolkit/version.info', Buffer.from('another marker'))
  await expect(fetch.execute({ remotePath: header })).resolves.toMatchObject({ bytes: 6 })
  await expect(fetch.execute({ remotePath: '/opt/vendor/ascend-toolkit/other/secret' })).rejects.toThrow(/allowed/)
})

test('turn-stopping steers once per owed retry, and only for the owning session', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'canness-plugin-'))
  const lp = fakeCtx()
  loop.apply(lp as never, { workspace, ...policy })
  const stopping = lp.listeners.find(item => item.event === 'agent/turn-stopping')!
  const statePath = join(workspace, '.canness', 'state.json')
  const steered: string[] = []
  const agentFor = (id: string) => ({ agent: { session: { id }, steer: (message: { content: { text?: string }[] }) => {
    steered.push(message.content[0]?.text ?? '')
  } } })

  saveState(statePath, {
    ...emptyState(), ownerSessionId: 'session-a', pendingSteer: true, lastReport: failReport('perf_fail'),
  })
  stopping.fn(agentFor('session-b'))
  expect(steered).toHaveLength(0)

  stopping.fn(agentFor('session-a'))
  expect(steered).toHaveLength(1)

  // Consumed: a second turn end in the same session does not steer again.
  stopping.fn(agentFor('session-a'))
  expect(steered).toHaveLength(1)

  // A new report owes a new retry.
  saveState(statePath, {
    ...emptyState(), ownerSessionId: 'session-a', pendingSteer: true, lastReport: failReport('perf_fail'),
  })
  stopping.fn(agentFor('session-a'))
  expect(steered).toHaveLength(2)
})

test('logs once for an unclaimed legacy task without steering either session', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'canness-plugin-'))
  const warnings: string[] = []
  const lp = { ...fakeCtx(), logger: () => ({ warn: (message: string) => warnings.push(message) }) }
  const statePath = join(workspace, '.canness', 'state.json')
  saveState(statePath, { ...emptyState(), lastReport: failReport('perf_fail'), pendingSteer: true })
  loop.apply(lp as never, { workspace, ...policy })
  const pre = lp.listeners.find(item => item.event === 'agent/pre-step')!
  const stopping = lp.listeners.find(item => item.event === 'agent/turn-stopping')!
  const enter = async () => ({ kind: 'enter' as const, messages: [] })
  const sessionA = { agent: { session: { id: 'a' } } }
  const steered: unknown[] = []
  const sessionB = { agent: { session: { id: 'b' }, steer: (message: unknown) => steered.push(message) } }
  expect((await pre.fn(sessionA, enter)).messages).toHaveLength(0)
  stopping.fn(sessionB)
  expect(steered).toHaveLength(0)
  expect(warnings).toHaveLength(1)
  expect(warnings[0]).toContain('run_evaluation')
  expect(loadState(statePath).pendingSteer).toBe(true)
  saveState(statePath, { ...loadState(statePath), ownerSessionId: 'b' })
  stopping.fn(sessionB)
  expect(steered).toHaveLength(1)
  expect(warnings).toHaveLength(1)
})

test('automatic prompts obey the interval and per-report cap', () => {
  const workspace = mkdtempSync(join(tmpdir(), 'canness-plugin-'))
  const lp = fakeCtx()
  let now = 100_000
  loop.apply(lp as never, { workspace, ...policy, minSteerIntervalMs: 30_000, maxSteerPerReport: 3 }, () => now)
  const stopping = lp.listeners.find(item => item.event === 'agent/turn-stopping')!
  const statePath = join(workspace, '.canness', 'state.json')
  let count = 0
  const payload = { agent: { session: { id: 'session-a' }, steer: () => { count += 1 } } }
  const owed = () => saveState(statePath, {
    ...loadState(statePath), pendingSteer: true,
  })
  saveState(statePath, {
    ...emptyState(), ownerSessionId: 'session-a', pendingSteer: true, lastReport: failReport('perf_fail'),
  })
  stopping.fn(payload)
  expect(count).toBe(1)
  expect(loadState(statePath)).toMatchObject({ steerCount: 1, lastSteerAt: now, pendingSteer: false })
  owed()
  now += 29_999
  stopping.fn(payload)
  expect(count).toBe(1)
  now += 1
  stopping.fn(payload)
  expect(count).toBe(2)
  owed()
  now += 30_000
  stopping.fn(payload)
  expect(count).toBe(3)
  owed()
  now += 30_000
  stopping.fn(payload)
  expect(count).toBe(3)
  expect(loadState(statePath).pendingSteer).toBe(true)
  // A new report resets the fuse, including the timestamp.
  saveState(statePath, {
    ...loadState(statePath), steerCount: 0, lastSteerAt: 0, pendingSteer: true,
  })
  stopping.fn(payload)
  expect(count).toBe(4)
})

test('run_evaluation validates the newest export of the evaluated package without being asked', async () => {
  const pkg = readyPackage()
  const source = join(pkg.workspace, 'submissions', `${pkg.generationId}-auto01`, 'source')
  mkdirSync(source, { recursive: true })
  const body = '#!/bin/bash\n'
  writeFileSync(join(source, 'build.sh'), body)
  writeFileSync(join(source, 'provenance.json'), JSON.stringify({
    generationId: pkg.generationId,
    packageHash: packageHash(join(pkg.workspace, 'packages', pkg.generationId)),
    files: { 'build.sh': sha256(body) },
  }))
  const remote = new MemoryRemote()
  let validations = 0
  remote.execHandler = command => {
    if (command.includes('validate_submission.py')) {
      validations++
      return { code: 0, stdout: 'CANNESS_SUBMISSION_REPORT {"status":"validated","correctness":"user-golden-passed"}\n', stderr: '' }
    }
    return { code: 0, stdout: '', stderr: '' }
  }
  remote.appearOnRead(evaluationResultPath(pkg.generationId), Buffer.from(JSON.stringify({
    ...failReport('perf_fail'),
    compile: { ok: true, log: '' },
    correctness: { ok: true, maxRelativeError: 0 },
    performance: { kernelTimeUs: 200, targetUs: 150 },
  })), 1)
  const ctx = fakeCtx()
  evalPlugin.apply(ctx as never, evalConfig(pkg.workspace, { privateKeyPath: vol(keyFile(pkg.workspace)) }), async () => remote)
  const run = ctx.toolsRegistered[0]!
  const outcome = await run.execute({}) as { submission?: { status?: string; auto?: boolean } }
  expect(outcome.submission).toMatchObject({ status: 'validated', auto: true })
  expect(validations).toBe(1)
})

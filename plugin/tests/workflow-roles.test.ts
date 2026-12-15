import { expect, test } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dispatch } from '../src/workflow-roles.ts'
import { loadWorkflow, workflow } from '../src/workflow.ts'
import { emptyState } from '../src/policy.ts'
import { parseSpec } from '../src/spec.ts'

function setup() {
  const workspace = mkdtempSync(join(tmpdir(), 'canness-roles-'))
  const state = { ...emptyState(), generationId: 'gen-12345678', spec: parseSpec({
    operator_name: 'Copy', operator_type: 'elementwise',
    input_specs: [{ name: 'x', shape: ['16'], dtype: 'float16' }],
    output_specs: [{ name: 'y', shape: ['16'], dtype: 'float16' }],
    target_platform: { chip: 'Ascend910B2' }, performance_target: { metric: 'kernel_time', target_us: 50 },
  }) }
  workflow(workspace, state, 'start')
  return { workspace, state }
}

const route = { roleProvider: 'mock', roleModel: 'test' }

test('planning runs concurrently in isolated contexts without tools or history', async () => {
  const { workspace, state } = setup()
  const calls: string[] = []
  await dispatch({ async *stream(options) {
    expect(options.tools).toEqual([])
    expect(options.messages).toHaveLength(1)
    calls.push(options.system!)
    await Promise.resolve()
    expect(calls).toHaveLength(2)
    yield { type: 'text-delta', index: 0, text: options.system!.split('.')[0]! }
    yield { type: 'finish', reason: { kind: 'stop' } }
  } }, route, workspace, state, 'plan_parallel')
  expect(loadWorkflow(workspace, state)).toMatchObject({ design: 'Architect', blackbox: 'Independent tester' })
})

test('cancellation produces no partial plan', async () => {
  const { workspace, state } = setup()
  const controller = new AbortController()
  await expect(dispatch({ async *stream() {
    await Promise.resolve()
    controller.abort()
    yield { type: 'finish', reason: { kind: 'stop' } }
  } }, route, workspace, state, 'plan_parallel', controller.signal)).rejects.toThrow()
  expect(loadWorkflow(workspace, state)?.events).toHaveLength(1)
})

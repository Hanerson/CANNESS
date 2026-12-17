/** Prompt strategy, immutability, and per-agent binding tests. */

import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { CANNESS_BASE_PROMPT } from '../src/workbench/base-prompt.js'
import { BASE_TEMPLATE_ID, PromptTemplateStore } from '../src/workbench/prompt-store.js'
import { BuiltinBaseStrategy, SystemPromptPolicy } from '../src/workbench/prompt-policy.js'
import { CANNESS_PROMPT_SECTION, registerCannessSystemPrompt } from '../src/workbench/prompt-runtime.js'
import { WorkbenchError, WorkbenchStore } from '../src/workbench/store.js'

function tempFile(name: string): string {
  return join(mkdtempSync(join(tmpdir(), 'canness-prompt-')), name)
}

function expectBuiltinImmutable(action: () => unknown): void {
  try {
    action()
    throw new Error('expected WorkbenchError')
  } catch (error) {
    expect(error).toBeInstanceOf(WorkbenchError)
    expect((error as WorkbenchError).code).toBe('builtin-immutable')
    expect((error as WorkbenchError).status).toBe(403)
  }
}

describe('CANNESS prompt strategies', () => {
  it('keeps the built-in base strategy read-only and always composed first', () => {
    const file = tempFile('prompts.json')
    const store = new PromptTemplateStore(file)
    const policy = new SystemPromptPolicy(store)
    const base = new BuiltinBaseStrategy()
    expect(base.builtIn).toBe(true)
    expect(base.editable).toBe(false)
    expect(base.deletable).toBe(false)
    expect(base.render()).toBe(CANNESS_BASE_PROMPT)
    expect(policy.render()).toBe(CANNESS_BASE_PROMPT)

    const created = store.create('性能优先', '优先给出性能证据。')
    store.activate(created.id)
    expect(policy.render()).toBe(`${CANNESS_BASE_PROMPT}\n\n优先给出性能证据。`)
    const view = policy.view()
    expect(view.base).toMatchObject({ id: 'base', builtIn: true, editable: false, deletable: false })
    expect(view.base.prompt).toBe(CANNESS_BASE_PROMPT)
    expect(view.templates).toHaveLength(1)
    expect(view.activeId).toBe(created.id)
  })

  it('rejects every base mutation at the store boundary', () => {
    const store = new PromptTemplateStore(tempFile('prompts.json'))
    expectBuiltinImmutable(() => store.update(BASE_TEMPLATE_ID, 'x', 'y'))
    expectBuiltinImmutable(() => store.remove(BASE_TEMPLATE_ID))
    expect(store.activeId()).toBe(BASE_TEMPLATE_ID)
    store.activate(BASE_TEMPLATE_ID)
    expect(store.activeId()).toBe(BASE_TEMPLATE_ID)
  })

  it('ignores a hand-written base record in the editable file', () => {
    const file = tempFile('prompts.json')
    writeFileSync(file, JSON.stringify({
      schemaVersion: 1,
      activeId: 'base',
      templates: [{
        id: 'base',
        name: '被覆盖的模板',
        prompt: '这不是真正的基础模板',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      }],
    }))
    const store = new PromptTemplateStore(file)
    const policy = new SystemPromptPolicy(store)
    expect(store.list()).toEqual([])
    expect(policy.render()).toBe(CANNESS_BASE_PROMPT)
    expect(policy.view().base.prompt).toBe(CANNESS_BASE_PROMPT)
  })

  it('never persists the base prompt into the user template file', () => {
    const file = tempFile('prompts.json')
    const store = new PromptTemplateStore(file)
    store.create('模板', '追加内容')
    const raw = readFileSync(file, 'utf8')
    expect(raw).not.toContain(CANNESS_BASE_PROMPT.slice(0, 20))
    expect(store.list()).toHaveLength(1)
  })

  it('binds the policy only to sessions owned by CANNESS', () => {
    const file = tempFile('workbench.json')
    const workbench = new WorkbenchStore(file)
    workbench.addWorkspace('w1')
    workbench.recordSession('w1', 'owned')
    const promptFile = tempFile('prompts.json')
    const store = new PromptTemplateStore(promptFile)
    const behavior = store.create('性能优先', '只追加给 CANNESS 会话。')
    store.activate(behavior.id)
    const policy = new SystemPromptPolicy(store)
    const sections = new Map<string, { name: string; text: () => string }>()
    const agent = (id: string) => ({
      id,
      ctx: {
        systemPrompt: {
          section: (section: { name: string; text: () => string }) => {
            sections.set(id, section)
            return () => { sections.delete(id) }
          },
        },
      },
    })
    let created: ((payload: { agent: ReturnType<typeof agent> }) => void) | undefined
    const ctx = {
      agents: { list: () => [agent('owned'), agent('ordinary')] },
      on: (name: string, handler: (payload: { agent: ReturnType<typeof agent> }) => void) => {
        if (name === 'agent/created') created = handler
        return () => {}
      },
    } as unknown as Context
    const dispose = registerCannessSystemPrompt(ctx, workbench, policy)
    expect(sections.get('owned')?.name).toBe(CANNESS_PROMPT_SECTION)
    expect(sections.get('owned')?.text()).toBe(`${CANNESS_BASE_PROMPT}\n\n只追加给 CANNESS 会话。`)
    expect(sections.get('ordinary')?.text()).toBe('')
    expect(typeof created).toBe('function')
    dispose()
    expect(sections.size).toBe(0)
  })
})

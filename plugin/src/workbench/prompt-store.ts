/**
 * Persisted user behavior templates for the CANNESS system prompt.
 *
 * The built-in base template is deliberately absent from this file. Reads drop
 * any hand-written `base` entry, and every mutation rejects the reserved id:
 * the editable store can therefore never replace or delete the built-in text.
 */

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { PromptTemplateRecord } from './types.js'
import { WorkbenchError } from './store.js'

/** The reserved id of the immutable built-in base prompt. */
export const BASE_TEMPLATE_ID = 'base'

const NAME_MAX = 120
const PROMPT_MAX = 100_000
const CUSTOM_ID = /^[A-Za-z0-9_-]{1,100}$/

interface PromptStoreState {
  schemaVersion: 1
  activeId: string
  templates: PromptTemplateRecord[]
}

function emptyState(): PromptStoreState {
  return { schemaVersion: 1, activeId: BASE_TEMPLATE_ID, templates: [] }
}

function validText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max && !value.includes('\u0000')
}

function validName(value: unknown): value is string {
  return validText(value, NAME_MAX) && !/[\u0000-\u001f\u007f]/.test(value)
}

function readState(file: string): PromptStoreState {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyState()
    throw new WorkbenchError('prompts-unreadable', 'CANNESS 提示词文件无法读取。', 503)
  }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new WorkbenchError('invalid-prompt-state', 'CANNESS 提示词文件不是有效 JSON。', 503)
  }
  if (!value || typeof value !== 'object') {
    throw new WorkbenchError('invalid-prompt-state', 'CANNESS 提示词文件格式无效。', 503)
  }
  const data = value as Partial<PromptStoreState>
  if (data.schemaVersion !== 1 || !Array.isArray(data.templates)) {
    throw new WorkbenchError('invalid-prompt-state', 'CANNESS 提示词文件格式无效。', 503)
  }
  const templates: PromptTemplateRecord[] = []
  const ids = new Set<string>()
  for (const raw of data.templates) {
    if (!raw || typeof raw !== 'object') {
      throw new WorkbenchError('invalid-prompt-state', 'CANNESS 提示词文件包含无效模板。', 503)
    }
    const item = raw as Partial<PromptTemplateRecord>
    // A hand-written base entry is ignored: the built-in base never comes from disk.
    if (item.id === BASE_TEMPLATE_ID) continue
    if (typeof item.id !== 'string' || !CUSTOM_ID.test(item.id) || ids.has(item.id)
      || !validName(item.name) || !validText(item.prompt, PROMPT_MAX)) {
      throw new WorkbenchError('invalid-prompt-state', 'CANNESS 提示词文件包含无效模板。', 503)
    }
    ids.add(item.id)
    const now = new Date().toISOString()
    templates.push({
      id: item.id,
      name: item.name,
      prompt: item.prompt,
      createdAt: typeof item.createdAt === 'string' && item.createdAt.length > 0 ? item.createdAt : now,
      updatedAt: typeof item.updatedAt === 'string' && item.updatedAt.length > 0 ? item.updatedAt : now,
    })
  }
  const activeId = typeof data.activeId === 'string' && (data.activeId === BASE_TEMPLATE_ID || ids.has(data.activeId))
    ? data.activeId
    : BASE_TEMPLATE_ID
  return { schemaVersion: 1, activeId, templates }
}

function writeState(file: string, state: PromptStoreState): void {
  mkdirSync(dirname(file), { recursive: true })
  const temporary = `${file}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, JSON.stringify(state, null, 2), { encoding: 'utf8', mode: 0o600 })
    renameSync(temporary, file)
  } finally {
    rmSync(temporary, { force: true })
  }
}

/** CRUD over user behavior templates. Base id mutations are always refused. */
export class PromptTemplateStore {
  private state: PromptStoreState

  constructor(private readonly file: string) {
    this.state = readState(file)
  }

  list(): PromptTemplateRecord[] {
    return this.state.templates.map(item => ({ ...item }))
  }

  find(id: string): PromptTemplateRecord | undefined {
    const item = this.state.templates.find(entry => entry.id === id)
    return item === undefined ? undefined : { ...item }
  }

  activeId(): string {
    return this.state.activeId
  }

  create(nameInput: string, promptInput: string): PromptTemplateRecord {
    const name = nameInput.trim()
    if (!validName(name)) throw new WorkbenchError('invalid-template', '模板名称不能为空且不超过 120 个字符。')
    if (!validText(promptInput, PROMPT_MAX)) throw new WorkbenchError('invalid-template', '模板内容不能为空且不超过 100000 个字符。')
    const now = new Date().toISOString()
    const record: PromptTemplateRecord = {
      id: `custom-${randomUUID()}`,
      name,
      prompt: promptInput,
      createdAt: now,
      updatedAt: now,
    }
    const next: PromptStoreState = {
      ...this.state,
      templates: [...this.state.templates, record],
    }
    writeState(this.file, next)
    this.state = next
    return { ...record }
  }

  update(id: string, nameInput: string, promptInput: string): PromptTemplateRecord {
    if (id === BASE_TEMPLATE_ID) {
      throw new WorkbenchError('builtin-immutable', '内置基础模板不可修改或删除。', 403)
    }
    const name = nameInput.trim()
    if (!validName(name)) throw new WorkbenchError('invalid-template', '模板名称不能为空且不超过 120 个字符。')
    if (!validText(promptInput, PROMPT_MAX)) throw new WorkbenchError('invalid-template', '模板内容不能为空且不超过 100000 个字符。')
    const index = this.state.templates.findIndex(item => item.id === id)
    if (index < 0) throw new WorkbenchError('unknown-template', '行为模板不存在。', 404)
    const updated: PromptTemplateRecord = {
      ...this.state.templates[index]!,
      name,
      prompt: promptInput,
      updatedAt: new Date().toISOString(),
    }
    const templates = [...this.state.templates]
    templates[index] = updated
    const next: PromptStoreState = { ...this.state, templates }
    writeState(this.file, next)
    this.state = next
    return { ...updated }
  }

  remove(id: string): void {
    if (id === BASE_TEMPLATE_ID) {
      throw new WorkbenchError('builtin-immutable', '内置基础模板不可修改或删除。', 403)
    }
    if (!this.state.templates.some(item => item.id === id)) {
      throw new WorkbenchError('unknown-template', '行为模板不存在。', 404)
    }
    const templates = this.state.templates.filter(item => item.id !== id)
    const next: PromptStoreState = {
      ...this.state,
      templates,
      activeId: this.state.activeId === id ? BASE_TEMPLATE_ID : this.state.activeId,
    }
    writeState(this.file, next)
    this.state = next
  }

  activate(id: string): void {
    if (id !== BASE_TEMPLATE_ID && !this.state.templates.some(item => item.id === id)) {
      throw new WorkbenchError('unknown-template', '行为模板不存在。', 404)
    }
    if (this.state.activeId === id) return
    const next: PromptStoreState = { ...this.state, activeId: id }
    writeState(this.file, next)
    this.state = next
  }
}

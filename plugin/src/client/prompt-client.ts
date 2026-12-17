/** Browser client for the CANNESS behavior-template routes. */

import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { PromptTemplatesView } from '../workbench/types.js'

export interface PromptUiState {
  status: 'loading' | 'ready' | 'error'
  error: string
  notice: string
  view: PromptTemplatesView | null
  busy: boolean
}

function messageOf(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.length > 0 ? error.message : fallback
}

function jsonMessage(value: unknown, fallback: string): string {
  if (value !== null && typeof value === 'object' && typeof (value as { message?: unknown }).message === 'string') {
    return (value as { message: string }).message
  }
  return fallback
}

/** Prompt-template controller. The Host remains the authority for every write. */
export class PromptClient {
  readonly store: SnapshotStore<PromptUiState> = createSnapshotStore<PromptUiState>({
    status: 'loading',
    error: '',
    notice: '',
    view: null,
    busy: false,
  })

  start(): () => void {
    void this.refresh()
    return () => {}
  }

  private async request(body?: Record<string, unknown>): Promise<PromptTemplatesView> {
    const response = await fetch('canness/prompts', {
      method: body === undefined ? 'GET' : 'POST',
      headers: body === undefined
        ? { accept: 'application/json' }
        : { accept: 'application/json', 'content-type': 'application/json' },
      cache: 'no-store',
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const value: unknown = await response.json().catch(() => null)
    if (!response.ok) {
      throw new Error(jsonMessage(value, `CANNESS 模板请求失败（HTTP ${String(response.status)}）。`))
    }
    if (value === null || typeof value !== 'object') throw new Error('CANNESS 模板接口返回了无效数据。')
    return value as PromptTemplatesView
  }

  async refresh(): Promise<void> {
    try {
      const view = await this.request()
      this.store.set({ ...this.store.getSnapshot(), status: 'ready', view, error: '' })
    } catch (error) {
      const state = this.store.getSnapshot()
      this.store.set({
        ...state,
        status: state.view === null ? 'error' : 'ready',
        error: messageOf(error, '无法读取 CANNESS 行为模板。'),
      })
    }
  }

  private async mutate(body: Record<string, unknown>, successNotice: string): Promise<boolean> {
    const state = this.store.getSnapshot()
    if (state.busy) return false
    this.store.set({ ...state, busy: true, error: '', notice: '' })
    try {
      const view = await this.request(body)
      this.store.set({ ...this.store.getSnapshot(), busy: false, view, status: 'ready', notice: successNotice })
      return true
    } catch (error) {
      this.store.set({ ...this.store.getSnapshot(), busy: false, error: messageOf(error, '模板操作失败。') })
      return false
    }
  }

  activate(id: string): Promise<boolean> {
    return this.mutate({ action: 'activate', id }, '行为模板已切换。')
  }

  create(name: string, prompt: string): Promise<boolean> {
    return this.mutate({ action: 'create', name, prompt }, '行为模板已添加。')
  }

  update(id: string, name: string, prompt: string): Promise<boolean> {
    return this.mutate({ action: 'update', id, name, prompt }, '行为模板已保存。')
  }

  remove(id: string): Promise<boolean> {
    return this.mutate({ action: 'remove', id }, '行为模板已删除。')
  }
}

/**
 * CANNESS workbench membership store.
 *
 * Only ownership is persisted here: registered workspace ids and the session
 * ids that belong to them. Paths, titles, running state and archive state stay
 * in the native DSH services and are joined at read time.
 */

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { WorkbenchState, WorkbenchView, WorkbenchWorkspaceRef } from './types.js'

/** One stable business or persistence failure. */
export class WorkbenchError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400,
  ) {
    super(message)
    this.name = 'WorkbenchError'
  }
}

const MAX_ID_LENGTH = 512

function validId(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= MAX_ID_LENGTH
    && !/[\u0000-\u001f\u007f]/.test(value)
}

function emptyState(): WorkbenchState {
  return { schemaVersion: 1, workspaces: [], sessions: [] }
}

function readState(file: string): WorkbenchState {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyState()
    throw new WorkbenchError('workbench-unreadable', 'CANNESS 工作台归属文件无法读取。', 503)
  }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new WorkbenchError('invalid-workbench-state', 'CANNESS 工作台归属文件不是有效 JSON。', 503)
  }
  if (!value || typeof value !== 'object') {
    throw new WorkbenchError('invalid-workbench-state', 'CANNESS 工作台归属文件格式无效。', 503)
  }
  const data = value as Partial<WorkbenchState>
  if (data.schemaVersion !== 1 || !Array.isArray(data.workspaces) || !Array.isArray(data.sessions)) {
    throw new WorkbenchError('invalid-workbench-state', 'CANNESS 工作台归属文件格式无效。', 503)
  }
  const workspaces: WorkbenchState['workspaces'] = []
  const workspaceIds = new Set<string>()
  for (const item of data.workspaces) {
    if (!item || typeof item !== 'object' || !validId(item.workspaceId) || workspaceIds.has(item.workspaceId)) {
      throw new WorkbenchError('invalid-workbench-state', 'CANNESS 工作台归属文件包含无效工作区。', 503)
    }
    workspaceIds.add(item.workspaceId)
    workspaces.push({ workspaceId: item.workspaceId })
  }
  const sessions: WorkbenchState['sessions'] = []
  const sessionIds = new Set<string>()
  for (const item of data.sessions) {
    if (!item || typeof item !== 'object' || !validId(item.sessionId) || !validId(item.workspaceId)
      || sessionIds.has(item.sessionId) || !workspaceIds.has(item.workspaceId)) {
      throw new WorkbenchError('invalid-workbench-state', 'CANNESS 工作台归属文件包含无效会话。', 503)
    }
    sessionIds.add(item.sessionId)
    sessions.push({ sessionId: item.sessionId, workspaceId: item.workspaceId })
  }
  return { schemaVersion: 1, workspaces, sessions }
}

/** Atomic replacement for the small membership file. */
function writeState(file: string, state: WorkbenchState): void {
  mkdirSync(dirname(file), { recursive: true })
  const temporary = `${file}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, JSON.stringify(state, null, 2), { encoding: 'utf8', mode: 0o600 })
    renameSync(temporary, file)
  } finally {
    rmSync(temporary, { force: true })
  }
}

/** Persisted CANNESS workspace/session ownership. */
export class WorkbenchStore {
  private state: WorkbenchState

  constructor(private readonly file: string) {
    this.state = readState(file)
  }

  /** Copy of the current membership, safe for callers to mutate. */
  snapshot(): WorkbenchState {
    return {
      schemaVersion: 1,
      workspaces: this.state.workspaces.map(item => ({ ...item })),
      sessions: this.state.sessions.map(item => ({ ...item })),
    }
  }

  hasWorkspace(workspaceId: string): boolean {
    return this.state.workspaces.some(item => item.workspaceId === workspaceId)
  }

  hasSession(sessionId: string): boolean {
    return this.state.sessions.some(item => item.sessionId === sessionId)
  }

  workspaceIdOfSession(sessionId: string): string | undefined {
    return this.state.sessions.find(item => item.sessionId === sessionId)?.workspaceId
  }

  /** Add a workspace to CANNESS without touching its native registration. */
  addWorkspace(workspaceId: string): boolean {
    if (!validId(workspaceId)) throw new WorkbenchError('invalid-workspace', '工作区 id 无效。')
    if (this.hasWorkspace(workspaceId)) return false
    const next: WorkbenchState = {
      ...this.state,
      workspaces: [...this.state.workspaces, { workspaceId }],
    }
    writeState(this.file, next)
    this.state = next
    return true
  }

  /** Remove CANNESS ownership only; the native workspace and sessions remain. */
  removeWorkspace(workspaceId: string): boolean {
    if (!this.hasWorkspace(workspaceId)) return false
    const next: WorkbenchState = {
      ...this.state,
      workspaces: this.state.workspaces.filter(item => item.workspaceId !== workspaceId),
      sessions: this.state.sessions.filter(item => item.workspaceId !== workspaceId),
    }
    writeState(this.file, next)
    this.state = next
    return true
  }

  /** Record one session; repeated registration is idempotent. */
  recordSession(workspaceId: string, sessionId: string): boolean {
    if (!validId(workspaceId) || !validId(sessionId)) {
      throw new WorkbenchError('invalid-session', '工作区或会话 id 无效。')
    }
    if (!this.hasWorkspace(workspaceId)) {
      throw new WorkbenchError('unknown-workspace', '请先把该工作区加入 CANNESS。', 404)
    }
    const previous = this.workspaceIdOfSession(sessionId)
    if (previous !== undefined) {
      if (previous === workspaceId) return false
      throw new WorkbenchError('session-conflict', '该会话已归属其他 CANNESS 工作区。', 409)
    }
    const next: WorkbenchState = {
      ...this.state,
      sessions: [...this.state.sessions, { sessionId, workspaceId }],
    }
    writeState(this.file, next)
    this.state = next
    return true
  }

  removeSession(sessionId: string): boolean {
    if (!this.hasSession(sessionId)) return false
    const next: WorkbenchState = {
      ...this.state,
      sessions: this.state.sessions.filter(item => item.sessionId !== sessionId),
    }
    writeState(this.file, next)
    this.state = next
    return true
  }
}

/** Join membership with live native workspace rows. */
export function workbenchView(store: WorkbenchStore, native: readonly WorkbenchWorkspaceRef[]): WorkbenchView {
  const nativeById = new Map(native.map(item => [item.workspaceId, item]))
  const state = store.snapshot()
  const workspaces = state.workspaces.flatMap(({ workspaceId }) => {
    const row = nativeById.get(workspaceId)
    return row === undefined ? [] : [{ workspaceId, path: row.path, title: row.title }]
  })
  const kept = new Set(workspaces.map(item => item.workspaceId))
  return {
    schemaVersion: 1,
    workspaces,
    sessions: state.sessions.filter(item => kept.has(item.workspaceId)).map(item => ({ ...item })),
  }
}

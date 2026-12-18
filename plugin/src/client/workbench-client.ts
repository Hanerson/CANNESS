/**
 * CANNESS workbench client model.
 *
 * The model owns the workbench/native mode, the CANNESS membership snapshot,
 * and the navigation wrappers that keep ordinary DSH sessions out of CANNESS
 * mode (one-way isolation). The native Conversation and Session services remain
 * the owners of chat, history, and agent execution.
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
// Type-only: SlotMap and context merges used by the workbench UI modules.
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-api-workspace-controller/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { WorkbenchView } from '../workbench/types.js'

/** Workbench mode owned by CANNESS. */
export type WorkbenchMode = 'canness' | 'native'

/** One workspace row rendered in the CANNESS sidebar. */
export interface WorkbenchWorkspaceRow {
  workspaceId: string
  title: string
  path: string
  sessions: WorkbenchSessionRow[]
}

/** One CANNESS session row rendered in the sidebar. */
export interface WorkbenchSessionRow {
  sessionId: string
  title: string
  running: boolean
  blank: boolean
  updatedAt: number
}

/** Snapshot read by the sidebar and workbench-home components. */
export interface WorkbenchUiState {
  mode: WorkbenchMode
  status: 'loading' | 'ready' | 'error'
  error: string
  notice: string
  membership: WorkbenchView | null
  workspaces: WorkbenchWorkspaceRow[]
  selectedWorkspaceId: string
  models: Array<{ id: string; label: string; provider: string; model: string }>
  selectedModelId: string
  activeSessionId: string
  busy: boolean
  adding: boolean
  addDialogOpen: boolean
  composerText: string
  composerFocus: number
}

const MODE_KEY = 'canness.ui.mode.v1'
const WORKSPACE_KEY = 'canness.ui.workspace.v1'
const HOME_PANEL = 'canness-workbench'
const CONFIG_PANEL = 'canness-config'
const PROMPTS_PANEL = 'canness-prompts'
const TASKS_PANEL = 'canness-tasks'
const HISTORY_PANEL = 'canness-history'

interface SessionSummaryLike {
  displayTitle?: string
  title?: string
  running: boolean
  blank: boolean
  updatedAt?: number
  retainedBy?: { mainView?: number }
}

interface SessionListSnapshotLike {
  byId: Record<string, SessionSummaryLike | undefined>
  phase?: string
}

interface SessionListLike {
  getSnapshot(): SessionListSnapshotLike
  subscribe(listener: () => void): () => void
}

interface SessionBindingLike {
  ctx: unknown
}

interface SessionReferenceLike {
  readonly sessionId: string
  readonly ready: Promise<SessionBindingLike>
  release(): void
}

interface SessionsLike {
  readonly list: SessionListLike
  create(options?: { workspaceId?: string; sessionId?: string; cwd?: string; agentPreset?: string }): Promise<string>
  retain(target: string, options: { source: string; signal?: AbortSignal }): SessionReferenceLike
}

interface WorkspaceRowLike {
  workspaceId: string
  title: string
  path: string
  sessionIds: readonly string[]
}

interface WorkspaceSnapshotLike {
  items: readonly WorkspaceRowLike[]
  archivedSessionIds: readonly string[]
  phase?: string
}

interface WorkspaceListLike {
  getSnapshot(): WorkspaceSnapshotLike
  subscribe(listener: () => void): () => void
}

interface WorkspacesLike {
  readonly list: WorkspaceListLike
  create(input: { path: string }): Promise<WorkspaceRowLike>
}

interface PanelInfoLike {
  activePanelId?: string | null
}

interface LayoutLike {
  readonly panelInfo: { getSnapshot(): PanelInfoLike; subscribe(listener: () => void): () => void }
  selectPanel(id: string | null): void
  toggleSidebar(): void
}

interface InputFacadeLike {
  submit(mode?: string, source?: string): void
}

interface ConversationInputLike {
  for(ctx: unknown): InputFacadeLike
  requestDraftInitialization(binding: unknown, options: { prompt: string; whenDraftExists: string }): string
}

interface ConversationLike {
  readonly input: ConversationInputLike
}

interface UiWorkspaceLike {
  startSession(workspaceId?: unknown, options?: unknown): void
  openSession(target: unknown): void
  archiveSession(sessionId: unknown, options?: unknown): Promise<void>
  forkSession(sessionId: unknown, onCreated?: (child: string) => void, options?: unknown): Promise<string>
  pickDirectory(): Promise<string | null>
}

interface NativePage {
  panel: string | null
  session: string | undefined
}

function readPref(key: string): string {
  try {
    return typeof localStorage === 'undefined' ? '' : localStorage.getItem(key) ?? ''
  } catch {
    return ''
  }
}

function writePref(key: string, value: string): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(key, value)
  } catch {
    // Storage is an optional convenience; the Host stays authoritative.
  }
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

/** Workbench client controller. One instance lives for the client plugin's lifetime. */
export class WorkbenchClient {
  readonly store: SnapshotStore<WorkbenchUiState> = createSnapshotStore<WorkbenchUiState>({
    mode: 'canness',
    status: 'loading',
    error: '',
    notice: '',
    membership: null,
    workspaces: [],
    selectedWorkspaceId: '',
    models: [],
    selectedModelId: '',
    activeSessionId: '',
    busy: false,
    adding: false,
    addDialogOpen: false,
    composerText: '',
    composerFocus: 0,
  })

  private readonly lifetime = new AbortController()
  private started = false
  private catalogGeneration = 0
  private refreshing: Promise<void> | undefined
  private poll: ReturnType<typeof setInterval> | undefined
  private pendingOpen: string | undefined
  private pendingTimer: ReturnType<typeof setTimeout> | undefined
  private nativePage: NativePage = { panel: null, session: undefined }
  private originalStart: UiWorkspaceLike['startSession'] | undefined
  private originalOpen: UiWorkspaceLike['openSession'] | undefined
  private originalArchive: UiWorkspaceLike['archiveSession'] | undefined
  private originalFork: UiWorkspaceLike['forkSession'] | undefined
  private uninstallNavigation: (() => void) | undefined

  constructor(private readonly ctx: ClientContext) {}

  private sessions(): SessionsLike {
    return this.ctx.sessions as unknown as SessionsLike
  }

  private workspaces(): WorkspacesLike {
    return this.ctx.workspaces as unknown as WorkspacesLike
  }

  private navigation(): UiWorkspaceLike {
    return this.ctx.uiWorkspace as unknown as UiWorkspaceLike
  }

  private layout(): LayoutLike {
    return this.ctx.layout as unknown as LayoutLike
  }

  private conversation(): ConversationLike | undefined {
    return (this.ctx as unknown as { conversation?: ConversationLike }).conversation
  }

  /** Start subscriptions and navigation interception. Returns the disposer. */
  start(): () => void {
    if (this.started) return () => {}
    this.started = true
    const storedMode = readPref(MODE_KEY)
    const storedWorkspace = readPref(WORKSPACE_KEY)
    this.store.set({
      ...this.store.getSnapshot(),
      mode: storedMode === 'native' ? 'native' : 'canness',
      selectedWorkspaceId: storedWorkspace,
    })
    this.installNavigation()
    const layout = this.layout()
    const refreshModels = (): void => { void this.refreshModels() }
    const stops = [
      this.ctx.remote.$on('llm/models-updated', refreshModels),
      this.ctx.remote.$on('llm/adapters-updated', refreshModels),
      this.ctx.remote.$on('settings/document-updated', refreshModels),
      this.ctx.remote.$on('credentials/record-updated', refreshModels),
      this.ctx.remote.$on('credentials/reference-updated', refreshModels),
      this.ctx.on('connection/reset', refreshModels),
      layout.panelInfo.subscribe(() => { this.onPanelChange() }),
      this.sessions().list.subscribe(() => { this.onCatalogChange() }),
      this.workspaces().list.subscribe(() => { this.onCatalogChange() }),
    ]
    this.onCatalogChange()
    this.onPanelChange()
    refreshModels()
    void this.refresh()
    this.poll = setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState !== 'hidden') void this.refresh()
    }, 5000)
    return () => {
      this.started = false
      this.lifetime.abort()
      if (this.poll !== undefined) clearInterval(this.poll)
      this.poll = undefined
      for (const stop of stops.reverse()) stop()
      this.uninstallNavigation?.()
      this.uninstallNavigation = undefined
      if (this.pendingTimer !== undefined) clearTimeout(this.pendingTimer)
      this.pendingTimer = undefined
    }
  }

  async refreshModels(): Promise<void> {
    const generation = ++this.catalogGeneration
    try {
      const result = await this.ctx.remote.models.catalog()
      if (!result.ok) throw new Error(result.error.message)
      if (generation !== this.catalogGeneration || this.lifetime.signal.aborted) return
      const models = result.value.groups.flatMap(group => group.models.map(model => ({
        id: JSON.stringify([group.id, model.id]), label: `${model.name || model.id} · ${group.name || group.id}`,
        provider: group.id, model: model.id,
      })))
      const state = this.store.getSnapshot()
      const selectedModelId = models.some(item => item.id === state.selectedModelId) ? state.selectedModelId : ''
      this.store.set({ ...state, models, selectedModelId })
    } catch (error) {
      if (generation === this.catalogGeneration && !this.lifetime.signal.aborted) {
        this.report(messageOf(error, '无法加载模型列表。'))
      }
    }
  }

  selectModel(id: string): void {
    const state = this.store.getSnapshot()
    if (!state.busy && (!id || state.models.some(item => item.id === id))) {
      this.store.set({ ...state, selectedModelId: id })
    }
  }

  private async applyModel(sessionId: string, state: WorkbenchUiState): Promise<void> {
    if (!state.selectedModelId) return
    const selected = state.models.find(item => item.id === state.selectedModelId)
    if (!selected) throw new Error('所选模型不可用。')
    const result = await this.ctx.remote.session.selectModel({
      sessionId: sessionId as Parameters<typeof this.ctx.remote.session.selectModel>[0]['sessionId'],
      provider: selected.provider, model: selected.model,
    })
    if (!result.ok) throw new Error(result.error.message)
  }

  private installNavigation(): void {
    const nav = this.navigation()
    this.originalStart = nav.startSession
    this.originalOpen = nav.openSession
    this.originalArchive = nav.archiveSession
    this.originalFork = nav.forkSession
    const originalStart = this.originalStart
    const originalOpen = this.originalOpen
    const originalArchive = this.originalArchive
    const originalFork = this.originalFork

    const start: UiWorkspaceLike['startSession'] = (workspaceId, options) => {
      if (this.store.getSnapshot().mode !== 'canness') {
        originalStart.call(nav, workspaceId, options)
        return
      }
      if (typeof workspaceId === 'string' && this.store.getSnapshot().workspaces.some(item => item.workspaceId === workspaceId)) {
        void this.newSession(workspaceId)
      } else {
        this.report('请先选择或添加工作目录。')
        void this.newSession(this.store.getSnapshot().selectedWorkspaceId)
      }
    }
    const open: UiWorkspaceLike['openSession'] = (target) => {
      if (this.store.getSnapshot().mode !== 'canness') {
        originalOpen.call(nav, target)
        return
      }
      const id = typeof target === 'string'
        ? target
        : target !== null && typeof target === 'object' && typeof (target as { sessionId?: unknown }).sessionId === 'string'
          ? (target as { sessionId: string }).sessionId
          : undefined
      if (id !== undefined && this.isOwned(id)) {
        this.openOwned(id)
        return
      }
      this.report('当前处于 CANNESS 工作台，请先返回原生工作台再打开普通会话。')
    }
    const archive: UiWorkspaceLike['archiveSession'] = async (sessionId, options) => {
      await originalArchive.call(nav, sessionId, options)
      if (this.store.getSnapshot().mode === 'canness') await this.refresh()
    }
    const fork: UiWorkspaceLike['forkSession'] = async (sessionId, onCreated, options) => {
      if (this.store.getSnapshot().mode !== 'canness') {
        return await originalFork.call(nav, sessionId, onCreated, options)
      }
      const source = String(sessionId)
      const workspaceId = this.store.getSnapshot().membership?.sessions.find(item => item.sessionId === source)?.workspaceId
      if (workspaceId === undefined) throw new Error('该会话不属于 CANNESS 工作台，请返回原生工作台后再分支。')
      const child = await originalFork.call(nav, sessionId, undefined, options)
      await this.registerSession(workspaceId, child)
      onCreated?.(child)
      return child
    }

    nav.startSession = start
    nav.openSession = open
    nav.archiveSession = archive
    nav.forkSession = fork
    this.uninstallNavigation = () => {
      if (nav.startSession === start) nav.startSession = originalStart
      if (nav.openSession === open) nav.openSession = originalOpen
      if (nav.archiveSession === archive) nav.archiveSession = originalArchive
      if (nav.forkSession === fork) nav.forkSession = originalFork
    }
  }

  private report(message: string): void {
    this.store.set({ ...this.store.getSnapshot(), notice: message, error: '' })
  }

  private fail(message: string): void {
    this.store.set({ ...this.store.getSnapshot(), error: message, notice: '' })
  }

  private currentPanel(): string | null {
    return this.layout().panelInfo.getSnapshot().activePanelId ?? null
  }

  private isWorkbenchPanel(panel: string | null): boolean {
    return panel === HOME_PANEL || panel === CONFIG_PANEL || panel === PROMPTS_PANEL
      || panel === TASKS_PANEL || panel === HISTORY_PANEL
  }

  private currentSessionId(): string | undefined {
    const list = this.sessions().list.getSnapshot()
    for (const [id, row] of Object.entries(list.byId)) {
      if (row !== undefined && (row.retainedBy?.mainView ?? 0) > 0) return id
    }
    return undefined
  }

  private isOwned(sessionId: string): boolean {
    return this.store.getSnapshot().membership?.sessions.some(item => item.sessionId === sessionId) === true
  }

  private onPanelChange(): void {
    const state = this.store.getSnapshot()
    const panel = this.currentPanel()
    if (state.mode === 'native') {
      this.captureNative(panel)
      if (panel === HOME_PANEL) this.enterCanness()
      return
    }
    this.guard()
  }

  private onCatalogChange(): void {
    this.rebuild()
    const state = this.store.getSnapshot()
    if (state.mode === 'native') {
      this.captureNative(this.currentPanel())
      return
    }
    const current = this.currentSessionId()
    if (this.pendingOpen !== undefined && current === this.pendingOpen) {
      this.pendingOpen = undefined
      if (this.pendingTimer !== undefined) clearTimeout(this.pendingTimer)
      this.pendingTimer = undefined
    }
    this.guard()
  }

  private captureNative(panel: string | null): void {
    if (this.isWorkbenchPanel(panel)) return
    const current = this.currentSessionId()
    const nativeSession = current !== undefined && !this.isOwned(current) ? current : undefined
    this.nativePage = { panel, session: nativeSession }
  }

  private rebuild(): void {
    const state = this.store.getSnapshot()
    const membership = state.membership
    if (membership === null) return
    const current = this.currentSessionId()
    const sessions = this.sessions().list.getSnapshot()
    const workspaces = this.workspaces().list.getSnapshot()
    const nativeWorkspaceById = new Map(workspaces.items.map(item => [item.workspaceId, item]))
    const archived = new Set(workspaces.archivedSessionIds)
    const registeredWorkspaces = new Set(membership.workspaces.map(item => item.workspaceId))
    const rows: WorkbenchWorkspaceRow[] = membership.workspaces.map((ref) => {
      const native = nativeWorkspaceById.get(ref.workspaceId)
      const sessionRows: WorkbenchSessionRow[] = membership.sessions
        .filter(item => item.workspaceId === ref.workspaceId)
        .flatMap((item) => {
          const row = sessions.byId[item.sessionId]
          if (row === undefined || archived.has(item.sessionId)) return []
          if (row.blank === true && item.sessionId !== current) return []
          return [{
            sessionId: item.sessionId,
            title: row.displayTitle ?? row.title ?? '未命名会话',
            running: row.running,
            blank: row.blank,
            updatedAt: row.updatedAt ?? 0,
          }]
        })
        .sort((left, right) => right.updatedAt - left.updatedAt)
      return {
        workspaceId: ref.workspaceId,
        title: native?.title ?? ref.title,
        path: native?.path ?? ref.path,
        sessions: sessionRows,
      }
    })
    let selectedWorkspaceId = state.selectedWorkspaceId
    if (!registeredWorkspaces.has(selectedWorkspaceId)) selectedWorkspaceId = rows[0]?.workspaceId ?? ''
    const activeSessionId = current !== undefined && !archived.has(current) && this.isOwned(current) ? current : ''
    const next: WorkbenchUiState = {
      ...state,
      workspaces: rows,
      selectedWorkspaceId,
      activeSessionId,
    }
    this.store.set(next)
    if (selectedWorkspaceId !== state.selectedWorkspaceId) writePref(WORKSPACE_KEY, selectedWorkspaceId)
  }

  private guard(): void {
    const state = this.store.getSnapshot()
    if (state.mode !== 'canness' || state.membership === null || this.pendingOpen !== undefined) return
    const panel = this.currentPanel()
    if (this.isWorkbenchPanel(panel)) return
    if (panel !== null) {
      this.selectHome()
      return
    }
    const current = this.currentSessionId()
    if (current === undefined || !this.isOwned(current)) this.selectHome()
  }

  private selectHome(): void {
    try {
      this.layout().selectPanel(HOME_PANEL)
    } catch (error) {
      this.fail(messageOf(error, '无法打开 CANNESS 工作台。'))
    }
  }

  private enterCanness(): void {
    const state = this.store.getSnapshot()
    if (state.mode === 'canness') return
    this.store.set({ ...state, mode: 'canness', error: '', notice: '' })
    writePref(MODE_KEY, 'canness')
    const panel = this.currentPanel()
    if (this.isWorkbenchPanel(panel)) return
    const current = this.currentSessionId()
    if (current !== undefined && this.isOwned(current)) {
      this.store.set({ ...this.store.getSnapshot(), activeSessionId: current })
      return
    }
    this.selectHome()
  }

  private exitCanness(): void {
    const state = this.store.getSnapshot()
    if (state.mode === 'native') return
    this.pendingOpen = undefined
    if (this.pendingTimer !== undefined) clearTimeout(this.pendingTimer)
    this.pendingTimer = undefined
    this.store.set({ ...state, mode: 'native', notice: '', error: '', activeSessionId: '' })
    writePref(MODE_KEY, 'native')
    const page = this.nativePage
    try {
      if (page.panel !== null) {
        this.layout().selectPanel(page.panel)
        return
      }
      this.layout().selectPanel(null)
      if (page.session !== undefined && this.sessions().list.getSnapshot().byId[page.session] !== undefined) {
        this.originalOpen?.call(this.navigation(), page.session)
        return
      }
      const current = this.currentSessionId()
      if (current !== undefined && this.isOwned(current)) this.originalStart?.call(this.navigation())
    } catch (error) {
      this.fail(messageOf(error, '无法返回原生工作台。'))
    }
  }

  /** Switch between the CANNESS workbench and the native DSH workbench. */
  setMode(mode: WorkbenchMode): void {
    if (mode === this.store.getSnapshot().mode) return
    if (mode === 'canness') this.enterCanness()
    else this.exitCanness()
  }

  /** Navigate to the CANNESS home main panel. */
  enterWorkbench(): void {
    if (this.store.getSnapshot().mode !== 'canness') {
      try {
        this.layout().selectPanel(HOME_PANEL)
      } catch (error) {
        this.fail(messageOf(error, '无法打开 CANNESS 工作台。'))
      }
      return
    }
    this.selectHome()
  }

  /** Return to the native DSH workbench. */
  exitToNative(): void {
    this.exitCanness()
  }

  /** Select one CANNESS workspace and persist the preference. */
  selectWorkspace(workspaceId: string): void {
    const state = this.store.getSnapshot()
    if (!state.workspaces.some(item => item.workspaceId === workspaceId)) return
    this.store.set({ ...state, selectedWorkspaceId: workspaceId })
    writePref(WORKSPACE_KEY, workspaceId)
  }

  openConfig(): void {
    try {
      this.layout().selectPanel(CONFIG_PANEL)
    } catch (error) {
      this.fail(messageOf(error, '无法打开服务器配置。'))
    }
  }

  openTemplates(): void {
    try {
      this.layout().selectPanel(PROMPTS_PANEL)
    } catch (error) {
      this.fail(messageOf(error, '无法打开行为模板。'))
    }
  }

  openOverview(): void {
    try {
      this.layout().selectPanel(HOME_PANEL)
    } catch (error) {
      this.fail(messageOf(error, '无法打开总览。'))
    }
  }

  openTasks(): void {
    try {
      this.layout().selectPanel(TASKS_PANEL)
    } catch (error) {
      this.fail(messageOf(error, '无法打开工作台。'))
    }
  }

  openHistory(): void {
    try {
      this.layout().selectPanel(HISTORY_PANEL)
    } catch (error) {
      this.fail(messageOf(error, '无法打开历史记录。'))
    }
  }

  /** Update the shared overview composer draft. */
  setComposerText(text: string): void {
    this.store.set({ ...this.store.getSnapshot(), composerText: text })
  }

  /** Clear the draft, focus the overview composer, and show the overview panel. */
  startNewTask(): void {
    const state = this.store.getSnapshot()
    this.store.set({
      ...state,
      composerText: '',
      composerFocus: state.composerFocus + 1,
      error: '',
      notice: '',
    })
    this.openOverview()
  }

  private beginOpen(sessionId: string): void {
    this.pendingOpen = sessionId
    if (this.pendingTimer !== undefined) clearTimeout(this.pendingTimer)
    this.pendingTimer = setTimeout(() => {
      if (this.pendingOpen === sessionId) {
        this.pendingOpen = undefined
        this.pendingTimer = undefined
        this.guard()
      }
    }, 4000)
    const workspaceId = this.store.getSnapshot().membership?.sessions.find(item => item.sessionId === sessionId)?.workspaceId
    this.store.set({
      ...this.store.getSnapshot(),
      activeSessionId: sessionId,
      ...workspaceId === undefined ? {} : { selectedWorkspaceId: workspaceId },
    })
    if (workspaceId !== undefined) writePref(WORKSPACE_KEY, workspaceId)
  }

  private openOwned(sessionId: string): void {
    if (this.originalOpen === undefined) throw new Error('DSH 会话导航服务不可用。')
    this.beginOpen(sessionId)
    try {
      this.originalOpen.call(this.navigation(), sessionId)
    } catch (error) {
      this.pendingOpen = undefined
      if (this.pendingTimer !== undefined) clearTimeout(this.pendingTimer)
      this.pendingTimer = undefined
      this.fail(messageOf(error, '无法打开 CANNESS 会话。'))
      throw error
    }
  }

  private findReusableBlank(workspaceId: string): string | undefined {
    const state = this.store.getSnapshot()
    const sessions = this.sessions().list.getSnapshot()
    const archived = new Set(this.workspaces().list.getSnapshot().archivedSessionIds)
    return state.membership?.sessions.find(item =>
      item.workspaceId === workspaceId
      && archived.has(item.sessionId) === false
      && sessions.byId[item.sessionId]?.blank === true)?.sessionId
  }

  private async waitForSession(sessionId: string): Promise<void> {
    if (this.sessions().list.getSnapshot().byId[sessionId] !== undefined) return
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        stop()
        reject(new Error('会话未在 DSH 会话目录中出现，请稍后重试。'))
      }, 10_000)
      const check = (): void => {
        if (this.sessions().list.getSnapshot().byId[sessionId] !== undefined || this.lifetime.signal.aborted) {
          clearTimeout(timer)
          stop()
          resolve()
        }
      }
      const stop = this.sessions().list.subscribe(check)
      check()
    })
  }

  private async postMembership(body: Record<string, unknown>): Promise<WorkbenchView> {
    const response = await fetch('canness/workbench', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      cache: 'no-store',
      signal: this.lifetime.signal,
      body: JSON.stringify(body),
    })
    const value: unknown = await response.json().catch(() => null)
    if (!response.ok) throw new Error(jsonMessage(value, `CANNESS 工作台请求失败（HTTP ${String(response.status)}）。`))
    if (value === null || typeof value !== 'object') throw new Error('CANNESS 工作台返回了无效数据。')
    return value as WorkbenchView
  }

  private applyMembership(view: WorkbenchView): void {
    this.store.set({ ...this.store.getSnapshot(), membership: view, status: 'ready', error: '' })
    this.rebuild()
    const state = this.store.getSnapshot()
    if (state.mode === 'canness') this.guard()
  }

  /** Reload workbench membership from the Host. */
  refresh(): Promise<void> {
    if (this.refreshing !== undefined) return this.refreshing
    this.refreshing = (async () => {
      try {
        const response = await fetch('canness/workbench', {
          headers: { accept: 'application/json' },
          cache: 'no-store',
          signal: this.lifetime.signal,
        })
        const value: unknown = await response.json().catch(() => null)
        if (!response.ok) throw new Error(jsonMessage(value, `无法读取 CANNESS 工作台（HTTP ${String(response.status)}）。`))
        if (value === null || typeof value !== 'object') throw new Error('CANNESS 工作台返回了无效数据。')
        if (this.lifetime.signal.aborted) return
        this.applyMembership(value as WorkbenchView)
      } catch (error) {
        if (this.lifetime.signal.aborted) return
        const state = this.store.getSnapshot()
        this.store.set({
          ...state,
          status: state.membership === null ? 'error' : 'ready',
          error: messageOf(error, '无法读取 CANNESS 工作台。'),
        })
      } finally {
        this.refreshing = undefined
      }
    })()
    return this.refreshing
  }

  private async registerWorkspace(workspaceId: string): Promise<void> {
    const view = await this.postMembership({ action: 'register-workspace', workspaceId })
    this.applyMembership(view)
  }

  private async registerSession(workspaceId: string, sessionId: string): Promise<void> {
    let lastError: unknown
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const view = await this.postMembership({ action: 'register-session', workspaceId, sessionId })
        this.applyMembership(view)
        return
      } catch (error) {
        lastError = error
      }
    }
    throw lastError
  }

  /** Open the manual add-directory dialog. */
  openAddDialog(): void {
    this.store.set({ ...this.store.getSnapshot(), addDialogOpen: true, error: '', notice: '' })
  }

  /** Close the add-directory dialog unless a directory operation is running. */
  closeAddDialog(): void {
    const state = this.store.getSnapshot()
    if (state.adding) return
    this.store.set({ ...state, addDialogOpen: false, error: '' })
  }

  /** Ask the native/host chooser for one path; null means cancel. */
  async pickDirectoryPath(): Promise<string | null> {
    try {
      return await this.navigation().pickDirectory()
    } catch (error) {
      this.store.set({
        ...this.store.getSnapshot(),
        addDialogOpen: true,
        error: `无法打开目录选择器，请手动输入绝对路径：${messageOf(error, '目录选择失败')}`,
      })
      return null
    }
  }

  /** Add one known absolute path as a native workspace and CANNESS membership. */
  async addDirectoryFromPath(pathInput: string): Promise<boolean> {
    const path = pathInput.trim()
    const state = this.store.getSnapshot()
    if (state.adding) return false
    if (path.length === 0) {
      this.store.set({ ...state, error: '请输入工作目录的绝对路径。' })
      return false
    }
    this.store.set({ ...state, adding: true, error: '', notice: '' })
    try {
      const workspace = await this.workspaces().create({ path })
      await this.registerWorkspace(workspace.workspaceId)
      this.store.set({
        ...this.store.getSnapshot(),
        adding: false,
        addDialogOpen: false,
        selectedWorkspaceId: workspace.workspaceId,
        notice: `已添加工作目录：${workspace.title}`,
      })
      writePref(WORKSPACE_KEY, workspace.workspaceId)
      return true
    } catch (error) {
      this.store.set({
        ...this.store.getSnapshot(),
        adding: false,
        error: messageOf(error, '添加工作目录失败。'),
      })
      return false
    }
  }

  /** Add a native directory/workspace and immediately make it the selected CANNESS workspace. */
  async addDirectory(): Promise<boolean> {
    const state = this.store.getSnapshot()
    if (state.adding) return false
    let path: string | null
    try {
      path = await this.pickDirectoryPath()
    } catch (error) {
      this.store.set({ ...this.store.getSnapshot(), error: messageOf(error, '无法打开目录选择器。') })
      return false
    }
    if (path === null) return false
    return await this.addDirectoryFromPath(path)
  }

  /** Start a blank CANNESS session in the selected workspace. */
  async newSession(workspaceId?: string): Promise<boolean> {
    const state = this.store.getSnapshot()
    if (state.busy) return false
    const target = workspaceId ?? state.selectedWorkspaceId
    if (!target || !state.workspaces.some(item => item.workspaceId === target)) {
      this.report('请先选择或添加工作目录。')
      this.selectHome()
      return false
    }
    this.store.set({ ...state, busy: true, error: '', notice: '', selectedWorkspaceId: target })
    writePref(WORKSPACE_KEY, target)
    try {
      const reusable = this.findReusableBlank(target)
      let sessionId: string
      if (reusable !== undefined) {
        sessionId = reusable
      } else {
        sessionId = await this.sessions().create({ workspaceId: target })
        await this.registerSession(target, sessionId)
      }
      await this.waitForSession(sessionId)
      await this.applyModel(sessionId, state)
      if (this.store.getSnapshot().mode !== 'canness') {
        this.store.set({ ...this.store.getSnapshot(), busy: false })
        return true
      }
      this.openOwned(sessionId)
      this.store.set({ ...this.store.getSnapshot(), busy: false, composerText: '' })
      return true
    } catch (error) {
      this.store.set({ ...this.store.getSnapshot(), busy: false, error: messageOf(error, '创建 CANNESS 会话失败。') })
      return false
    }
  }

  /** Start a new CANNESS session and deliver the home composer text as its first draft. */
  async launch(promptText: string): Promise<boolean> {
    const text = promptText.trim()
    if (text.length === 0) return this.newSession()
    const state = this.store.getSnapshot()
    if (state.busy) return false
    const workspaceId = state.selectedWorkspaceId
    if (!workspaceId || !state.workspaces.some(item => item.workspaceId === workspaceId)) {
      this.report('请先选择或添加工作目录。')
      this.selectHome()
      return false
    }
    const conversation = this.conversation()
    if (conversation === undefined) {
      this.report('当前 DSH 版本不提供对话输入服务，请直接打开新会话输入任务。')
      return false
    }
    this.store.set({ ...state, busy: true, error: '', notice: '' })
    try {
      const sessionId = await this.sessions().create({ workspaceId })
      await this.registerSession(workspaceId, sessionId)
      const reference = this.sessions().retain(sessionId, {
        source: 'controllerOperation',
        signal: this.lifetime.signal,
      })
      try {
        const binding = await reference.ready
        await this.applyModel(sessionId, state)
        const input = conversation.input.for(binding.ctx)
        const result = conversation.input.requestDraftInitialization(binding, {
          prompt: text,
          whenDraftExists: 'keep',
        })
        if (result !== 'applied') throw new Error('新会话已存在草稿，无法写入初始任务。')
        if (this.store.getSnapshot().mode !== 'canness') throw new Error('已离开 CANNESS 工作台。')
        this.openOwned(sessionId)
        input.submit('queue', 'click')
      } finally {
        reference.release()
      }
      this.store.set({ ...this.store.getSnapshot(), busy: false, composerText: '' })
      return true
    } catch (error) {
      this.store.set({ ...this.store.getSnapshot(), busy: false, error: messageOf(error, '无法开始 CANNESS 会话。') })
      return false
    }
  }

  /** Remove a confirmed row via DSH's reversible archive, without stopping running work. */
  async deleteSession(sessionId: string): Promise<boolean> {
    const state = this.store.getSnapshot()
    if (state.mode !== 'canness' || state.busy || this.lifetime.signal.aborted) return false
    if (!this.isOwned(sessionId) || !state.workspaces.some(ws => ws.sessions.some(row => row.sessionId === sessionId))) return false
    this.store.set({ ...state, busy: true, error: '', notice: '' })
    try {
      await this.navigation().archiveSession(sessionId)
      this.rebuild()
      this.guard()
      return true
    } catch (error) {
      this.store.set({ ...this.store.getSnapshot(), error: messageOf(error, '归档 CANNESS 会话失败。') })
      return false
    } finally {
      this.store.set({ ...this.store.getSnapshot(), busy: false })
    }
  }

  /** Open an owned CANNESS session. */
  openSession(sessionId: string): void {
    if (!this.isOwned(sessionId)) {
      this.report('该会话不属于 CANNESS 工作台。')
      return
    }
    try {
      this.openOwned(sessionId)
      this.store.set({ ...this.store.getSnapshot(), notice: '', error: '' })
    } catch {
      // openOwned already published the error.
    }
  }

  /** Toggle the AppFrame sidebar through the layout service. */
  toggleSidebar(): void {
    this.layout().toggleSidebar()
  }
}

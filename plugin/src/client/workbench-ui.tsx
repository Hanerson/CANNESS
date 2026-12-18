/** CANNESS workbench shell components. */

import { useEffect, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import cannessWordmark from './assets/canness-wordmark.png'
import type { WorkbenchFace } from './workbench-contract.ts'
import type { WorkbenchSessionRow, WorkbenchUiState } from './workbench-client.ts'
import type { PromptTemplateView } from '../workbench/types.js'
import { Dropdown } from './dropdown.tsx'
import { ConfirmAction, Feedback, Modal, Toast } from './feedback.tsx'
import {
  CannessMark, IconBack, IconChat, IconCheck, IconEdit, IconFolder, IconHistory, IconHome,
  IconLibrary, IconPanelLeft, IconPlus, IconSend, IconServer, IconSliders, IconTasks, IconTrash,
} from './workbench-icons.tsx'
import type { WorkbenchLocaleKey } from './workbench-locales.ts'

const OVERVIEW_PANEL = 'canness-workbench'
const TASKS_PANEL = 'canness-tasks'
const TEMPLATES_PANEL = 'canness-prompts'
const CONFIG_PANEL = 'canness-config'
const HISTORY_PANEL = 'canness-history'

type BaseProps = PropsLocale<'workbench.canness'> & InjectFace<WorkbenchFace>
type Translate = (key: WorkbenchLocaleKey) => string

interface FlatTask extends WorkbenchSessionRow {
  workspaceId: string
  workspaceTitle: string
  workspacePath: string
}

function flattenTasks(state: WorkbenchUiState): FlatTask[] {
  return state.workspaces
    .flatMap(workspace => workspace.sessions
      .map(session => ({
        ...session,
        workspaceId: workspace.workspaceId,
        workspaceTitle: workspace.title,
        workspacePath: workspace.path,
      })))
    .sort((left, right) => right.updatedAt - left.updatedAt)
}

function formatWhen(updatedAt: number): string {
  if (!Number.isFinite(updatedAt) || updatedAt <= 0) return ''
  const date = new Date(updatedAt)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleString([], { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
}

function TaskRow({ task, t, actions, busy, compact = false, current = false }: {
  task: FlatTask; t: Translate; actions: WorkbenchFace['actions']; busy: boolean; compact?: boolean; current?: boolean
}): ReactElement {
  return (
    <div className="cnw-session" data-current={current}>
    <button type="button" className="cnw-task-row" title={`${task.workspaceTitle} · ${task.title}`}
      aria-current={current || undefined} onClick={() => { actions.openSession(task.sessionId) }}>
      {compact && !task.running ? <IconChat size={15} /> : <span className={`cnw-task-dot ${task.running ? 'is-running' : ''}`} aria-hidden="true" />}
      <span className="cnw-task-main">
        <span className="cnw-task-title">{task.title}</span>
        {!compact && <span className="cnw-task-meta">
          {task.workspaceTitle}
          {formatWhen(task.updatedAt).length > 0 ? ` · ${formatWhen(task.updatedAt)}` : ''}
        </span>}
      </span>
      {!compact && <span className={`cnw-status-badge ${task.running ? 'cnw-status-running' : 'cnw-status-completed'}`}>
        {task.running ? t('statusRunning') : t('statusCompleted')}
      </span>}
    </button>
    {!task.running && <ConfirmAction className="cnw-icon-button cnw-remove" busy={busy}
      title={t('removeSession')} label={t('removeSession')} cancel={t('cancel')}
      description={`${task.workspaceTitle} · ${task.title}\n${t('confirmArchive')}`} run={() => actions.deleteSession(task.sessionId)}>
      <IconTrash size={15} />
    </ConfirmAction>}
    </div>
  )
}

const TASK_TEMPLATES: ReadonlyArray<{
  id: string
  titleKey: WorkbenchLocaleKey
  descKey: WorkbenchLocaleKey
  promptKey: WorkbenchLocaleKey
  icon: (props: { size?: number }) => ReactElement
}> = [
  {
    id: 'operator',
    titleKey: 'taskTemplateOperatorTitle',
    descKey: 'taskTemplateOperatorDesc',
    promptKey: 'starterAddOperator',
    icon: IconPlus,
  },
  {
    id: 'kernel',
    titleKey: 'taskTemplateKernelTitle',
    descKey: 'taskTemplateKernelDesc',
    promptKey: 'starterOptimizeKernel',
    icon: IconSliders,
  },
  {
    id: 'test',
    titleKey: 'taskTemplateTestTitle',
    descKey: 'taskTemplateTestDesc',
    promptKey: 'starterGenerateTest',
    icon: IconCheck,
  },
  {
    id: 'eval',
    titleKey: 'taskTemplateEvalTitle',
    descKey: 'taskTemplateEvalDesc',
    promptKey: 'starterRemoteEval',
    icon: IconServer,
  },
]

const NAV_ITEMS: ReadonlyArray<{
  id: string
  key: WorkbenchLocaleKey
  icon: (props: { size?: number }) => ReactElement
  action: keyof Pick<WorkbenchFace['actions'], 'openOverview' | 'openTasks' | 'openTemplates' | 'openConfig' | 'openHistory'>
}> = [
  { id: OVERVIEW_PANEL, key: 'overview', icon: IconHome, action: 'openOverview' },
  { id: TASKS_PANEL, key: 'tasksNav', icon: IconTasks, action: 'openTasks' },
  { id: TEMPLATES_PANEL, key: 'templatesNav', icon: IconLibrary, action: 'openTemplates' },
  { id: CONFIG_PANEL, key: 'serverNav', icon: IconServer, action: 'openConfig' },
  { id: HISTORY_PANEL, key: 'historyNav', icon: IconHistory, action: 'openHistory' },
]

/** Sidebar shown while the CANNESS workbench mode replaces the native sidebar slot. */
export function CannessSidebar(props: PropsRuntime<'sidebar'> & BaseProps): ReactElement {
  const { collapsed, drawer, t, actions, usePanelInfo, useWorkbench } = props
  const state = useWorkbench(snapshot => snapshot)
  const activePanel = usePanelInfo(info => info.activePanelId)
  const rail = collapsed && !drawer
  const busy = state.busy || state.adding

  if (rail) {
    return (
      <aside className="cnw-sidebar cnw-sidebar-rail" aria-label={t('brandLabel')}>
        <div className="cnw-rail-stack">
          <button type="button" className="cnw-rail-button" aria-label={t('overview')}
            title={t('overview')} onClick={actions.openOverview}>
            <CannessMark size={24} />
          </button>
          <button type="button" className="cnw-rail-button" aria-label={t('expand')}
            title={t('expand')} onClick={actions.toggleSidebar}>
            <IconPanelLeft size={18} />
          </button>
          <button type="button" className="cnw-rail-button" aria-label={t('newTask')}
            title={t('newTask')} disabled={busy} onClick={actions.startNewTask}>
            <IconPlus size={18} />
          </button>
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon
            return (
              <button type="button" className="cnw-rail-button" key={item.id}
                aria-label={t(item.key)} title={t(item.key)}
                aria-current={activePanel === item.id ? 'page' : undefined}
                onClick={actions[item.action]}>
                <Icon size={18} />
              </button>
            )
          })}
          <button type="button" className="cnw-rail-button" aria-label={t('returnNative')}
            title={t('returnNative')} onClick={actions.exitToNative}>
            <IconBack size={18} />
          </button>
        </div>
      </aside>
    )
  }

  return (
    <aside className="cnw-sidebar" aria-label={t('brandLabel')}>
      <div className="cnw-sidebar-top">
        <button type="button" className="cnw-brand" title={t('brandLabel')} onClick={actions.openOverview}>
          <CannessMark size={26} />
          <img src={cannessWordmark} alt={t('brand')} className="cnw-logo-word" />
        </button>
        <button type="button" className="cnw-icon-button" aria-label={t('collapse')}
          title={t('collapse')} onClick={actions.toggleSidebar}>
          <IconPanelLeft size={18} />
        </button>
      </div>
      <button type="button" className="cnw-sidebar-new" disabled={busy} onClick={actions.startNewTask}>
        <IconPlus size={16} />
        <span>{t('newTask')}</span>
      </button>
      <nav className="cnw-sidebar-nav" aria-label={t('brandLabel')}>
        {NAV_ITEMS.map((item) => {
          const Icon = item.icon
          return (
            <button type="button" className="cnw-nav-row" key={item.id}
              aria-current={activePanel === item.id ? 'page' : undefined}
              onClick={actions[item.action]}>
              <Icon size={17} />
              <span>{t(item.key)}</span>
            </button>
          )
        })}
      </nav>
      <nav className="cnw-sessions" aria-label={t('sessions')}>
        <h2>{t('sessions')}</h2>
        {flattenTasks(state).map(task => (
          <TaskRow key={task.sessionId} task={task} t={t} actions={actions} busy={busy} compact
            current={activePanel == null && state.activeSessionId === task.sessionId} />
        ))}
      </nav>
      <div className="cnw-sidebar-foot">
        <button type="button" className="cnw-nav-row" onClick={actions.exitToNative}>
          <IconBack size={16} />
          <span>{t('returnNative')}</span>
        </button>
      </div>
    </aside>
  )
}

/** Start a session in the selected workspace. */
export function WorkbenchOverview(props: BaseProps): ReactElement {
  const { t, actions, useWorkbench, usePrompts } = props
  const state = useWorkbench(snapshot => snapshot)
  const templates = usePrompts(snapshot => snapshot)
  const textarea = useRef<HTMLTextAreaElement>(null)
  const view = templates.view
  const busy = state.busy || state.adding

  useEffect(() => {
    if (state.composerFocus > 0) textarea.current?.focus()
  }, [state.composerFocus])

  const submit = async (): Promise<void> => {
    await actions.launch(state.composerText)
  }

  return (
    <main className="cnw-page cnw-home">
      <div className="cnw-overview">
        <h1><img className="cnw-logo-word" src={cannessWordmark} alt={t('brand')} /></h1>
        {state.status === 'loading' && state.membership === null
          ? <div className="cnw-loading">{t('loading')}</div>
          : (
              <>
                <div className="cnw-context-bar">
                  <Dropdown icon={<IconFolder size={17} />} label={t('workspaces')} value={state.selectedWorkspaceId}
                    disabled={!state.workspaces.length || busy} onChange={actions.selectWorkspace}
                    options={state.workspaces.length ? state.workspaces.map(item => ({ value: item.workspaceId, label: item.title }))
                      : [{ value: '', label: t('workspacePlaceholder') }]} />
                  <Dropdown icon={<IconSliders size={16} />} label={t('templates')} value={view?.activeId ?? 'base'}
                    disabled={busy || templates.busy || !view} onChange={id => { void actions.activateTemplate(id) }}
                    options={[{ value: 'base', label: t('baseTemplate') }, ...(view?.templates ?? []).map(item => ({ value: item.id, label: item.name }))]} />
                </div>
                <section className="cnw-composer">
                  <textarea ref={textarea} rows={3} className="cnw-composer-textarea"
                    aria-label={t('promptPlaceholder')} value={state.composerText}
                    placeholder={t('promptPlaceholder')} disabled={state.busy}
                    onKeyDown={event => {
                      if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return
                      event.preventDefault()
                      if (!event.repeat && !busy && !templates.busy && state.selectedWorkspaceId) void submit()
                    }}
                    onChange={(event) => { actions.setComposerText(event.target.value) }} />
                  <div className="cnw-composer-foot">
                    <Dropdown className="cnw-add-dir" iconOnly icon={<IconPlus size={19} />} label={t('addWorkspace')}
                      value="" disabled={busy} options={[{ value: 'browse', label: t('addWorkspace') }, { value: 'manual', label: t('manualPath') }]}
                      onChange={id => { if (id === 'browse') void actions.addDirectory(); else actions.openAddDialog() }} />
                    <Dropdown className="cnw-model" label={t('model')} disabled={busy} value={state.selectedModelId}
                      onChange={actions.selectModel} options={[{ value: '', label: t('defaultModel') }, ...state.models.map(item => ({ value: item.id, label: item.label }))]} />
                    <button type="button" className="cnw-send-button" title={t('send')}
                      data-empty={!state.composerText.trim()}
                      aria-label={t('send')} disabled={busy || templates.busy || !state.selectedWorkspaceId}
                      onClick={() => { void submit() }}>
                      <IconSend size={18} />
                    </button>
                  </div>
                </section>
              </>
            )}
      </div>
    </main>
  )
}

/** Task management page backed by CANNESS-owned sessions. */
export function WorkbenchTasksPage(props: BaseProps): ReactElement {
  const { t, actions, useWorkbench } = props
  const state = useWorkbench(snapshot => snapshot)
  const [filter, setFilter] = useState<'all' | 'running' | 'completed'>('all')
  const tasks = flattenTasks(state)
  const runningCount = tasks.filter(task => task.running).length
  const completedCount = tasks.length - runningCount
  const filtered = tasks.filter(task => filter === 'all' ? true : filter === 'running' ? task.running : !task.running)
  const tabs: Array<{ id: 'all' | 'running' | 'completed'; label: string; count: number }> = [
    { id: 'all', label: t('filterAll'), count: tasks.length },
    { id: 'running', label: t('filterRunning'), count: runningCount },
    { id: 'completed', label: t('filterCompleted'), count: completedCount },
  ]
  const empty = filter === 'running' ? t('noRunningTasks') : filter === 'completed' ? t('noCompletedTasks') : t('noTasks')

  return (
    <main className="cnw-page">
      <div className="cnw-panel-page cnw-panel-wide">
        <header className="cnw-page-header">
          <h1>{t('tasksTitle')}</h1>
          <button type="button" className="cnw-button cnw-button-primary" onClick={actions.startNewTask}>
            <IconPlus size={15} />
            {t('newTask')}
          </button>
        </header>
        <div className="cnw-tabs" role="tablist" aria-label={t('tasksTitle')}>
          {tabs.map(tab => (
            <button type="button" className="cnw-tab" key={tab.id} role="tab"
              aria-selected={filter === tab.id} onClick={() => { setFilter(tab.id) }}>
              {tab.label}
              <span className="cnw-tab-count">{tab.count}</span>
            </button>
          ))}
        </div>
        {filtered.length === 0
          ? <div className="cnw-empty-card">{empty}</div>
          : <div className="cnw-task-list cnw-task-list-page">{filtered.map(task => (
              <TaskRow key={task.sessionId} task={task} t={t} actions={actions} busy={state.busy || state.adding} />
            ))}</div>}
      </div>
    </main>
  )
}

/** Searchable history of CANNESS-owned sessions. */
export function WorkbenchHistoryPage(props: BaseProps): ReactElement {
  const { t, actions, useWorkbench } = props
  const state = useWorkbench(snapshot => snapshot)
  const [query, setQuery] = useState('')
  const tasks = flattenTasks(state)
  const needle = query.trim().toLowerCase()
  const filtered = needle.length === 0
    ? tasks
    : tasks.filter(task => `${task.title} ${task.workspaceTitle} ${task.workspacePath}`.toLowerCase().includes(needle))

  return (
    <main className="cnw-page">
      <div className="cnw-panel-page cnw-panel-wide">
        <header className="cnw-page-header">
          <h1>{t('historyTitle')}</h1>
        </header>
        <div className="cnw-search-row">
          <input className="cnw-input cnw-search-input" value={query} aria-label={t('historySearchPlaceholder')}
            placeholder={t('historySearchPlaceholder')}
            onChange={(event) => { setQuery(event.target.value) }} />
        </div>
        {filtered.length === 0
          ? <div className="cnw-empty-card">{t('noHistoryTasks')}</div>
          : <div className="cnw-task-list cnw-task-list-page">{filtered.map(task => (
              <TaskRow key={task.sessionId} task={task} t={t} actions={actions} busy={state.busy || state.adding} />
            ))}</div>}
      </div>
    </main>
  )
}

/** Main panel for the system prompt base and user behavior templates. */
export function PromptTemplatesPage(props: BaseProps): ReactElement {
  const { t, actions, usePrompts } = props
  const state = usePrompts(snapshot => snapshot)
  const view = state.view
  const [name, setName] = useState('')
  const [prompt, setPrompt] = useState('')
  const [editingId, setEditingId] = useState<string | null>(null)
  const busy = state.busy

  const reset = (): void => {
    setEditingId(null)
    setName('')
    setPrompt('')
  }
  const save = async (): Promise<void> => {
    const ok = editingId === null
      ? await actions.createTemplate(name, prompt)
      : await actions.updateTemplate(editingId, name, prompt)
    if (ok) reset()
  }
  const startEdit = (template: PromptTemplateView): void => {
    setEditingId(template.id)
    setName(template.name)
    setPrompt(template.prompt)
  }
  const remove = async (template: PromptTemplateView): Promise<void> => {
    const ok = await actions.removeTemplate(template.id)
    if (ok && editingId === template.id) reset()
  }

  return (
    <main className="cnw-page">
      <div className="cnw-panel-page">
        <h1 style={{ fontSize: 24, fontWeight: 600, margin: '0 0 6px' }}>{t('promptManagerTitle')}</h1>
        <p className="cnw-page-subtitle">{t('promptManagerSubtitle')}</p>
        {view === null
          ? <div className="cnw-loading">{t('templatesLoading')}</div>
          : (
              <>
                <section className="cnw-card">
                  <h2 className="cnw-card-title">{t('taskTemplatesTitle')}</h2>
                  <p className="cnw-card-hint">{t('taskTemplatesHint')}</p>
                  <div className="cnw-template-grid">
                    {TASK_TEMPLATES.map((template) => {
                      const Icon = template.icon
                      return (
                        <button type="button" className="cnw-template-card" key={template.id}
                          onClick={() => {
                            actions.setComposerText(t(template.promptKey))
                            actions.openOverview()
                          }}>
                          <span className="cnw-template-card-icon"><Icon size={18} /></span>
                          <span className="cnw-template-card-body">
                            <span className="cnw-template-card-title">{t(template.titleKey)}</span>
                            <span className="cnw-template-card-desc">{t(template.descKey)}</span>
                          </span>
                        </button>
                      )
                    })}
                  </div>
                </section>
                <section className="cnw-card">
                  <h2 className="cnw-card-title">
                    <CannessMark size={18} />
                    {t('baseTemplate')}
                    <span className="cnw-badge cnw-badge-lock">{t('baseTemplateMeta')}</span>
                    {view.activeId === 'base' && <span className="cnw-badge cnw-badge-active">{t('active')}</span>}
                  </h2>
                  <p className="cnw-card-hint">{t('baseTemplateHint')}</p>
                  <textarea className="cnw-textarea" readOnly aria-label={t('baseTemplate')} value={view.base.prompt} />
                  <div className="cnw-row" style={{ marginTop: 10 }}>
                    <span className="cnw-hint" style={{ margin: 0 }}>{t('baseReadonly')}</span>
                    <div className="cnw-spacer" />
                    <button type="button" className="cnw-button cnw-button-small"
                      disabled={busy || view.activeId === 'base'}
                      onClick={() => { void actions.activateTemplate('base') }}>
                      {t('onlyBase')}
                    </button>
                  </div>
                </section>
                <section className="cnw-card">
                  <h2 className="cnw-card-title">
                    {t('templates')}
                    <span className="cnw-badge">{t('customTemplate')}</span>
                  </h2>
                  <p className="cnw-card-hint">{t('templatesHint')}</p>
                  {view.templates.length === 0
                    ? <div className="cnw-empty">{t('templateEmpty')}</div>
                    : view.templates.map(template => (
                        <div className="cnw-template" key={template.id}>
                          <div className="cnw-template-summary">
                            <span>{template.name}</span>
                            <span className="cnw-badge">{t('customTemplate')}</span>
                            {view.activeId === template.id && <span className="cnw-badge cnw-badge-active">{t('active')}</span>}
                          </div>
                          <div className="cnw-template-prompt">{template.prompt}</div>
                          <div className="cnw-row">
                            <button type="button" className="cnw-button cnw-button-small"
                              disabled={busy || view.activeId === template.id}
                              onClick={() => { void actions.activateTemplate(template.id) }}>
                              <IconSliders size={13} />
                              {view.activeId === template.id ? t('active') : t('useTemplate')}
                            </button>
                            <button type="button" className="cnw-button cnw-button-small" disabled={busy}
                              onClick={() => { startEdit(template) }}>
                              <IconEdit size={13} />
                              {t('edit')}
                            </button>
                            <ConfirmAction className="cnw-button cnw-button-small" busy={busy} run={() => remove(template)}
                              label={t('delete')} title={t('deleteTemplate')} description={`${template.name}\n${t('confirmDeleteTemplate')}`} cancel={t('cancel')}>
                              <IconTrash size={13} />
                              {t('delete')}
                            </ConfirmAction>
                          </div>
                        </div>
                      ))}
                  <div className="cnw-template" style={{ marginTop: 14, borderTop: '1px solid var(--dsw-alias-border-l1)', paddingTop: 14 }}>
                    <div className="cnw-card-title" style={{ fontSize: 13 }}>
                      {editingId === null ? t('addTemplate') : t('edit')}
                    </div>
                    <label className="cnw-field">
                      <span className="cnw-field-label">{t('templateName')}</span>
                      <input className="cnw-input" value={name} disabled={busy}
                        placeholder={t('templateNamePlaceholder')}
                        onChange={(event) => { setName(event.target.value) }} />
                    </label>
                    <label className="cnw-field">
                      <span className="cnw-field-label">{t('templatePrompt')}</span>
                      <textarea className="cnw-textarea" value={prompt} disabled={busy}
                        placeholder={t('templatePromptPlaceholder')}
                        onChange={(event) => { setPrompt(event.target.value) }} />
                    </label>
                    <div className="cnw-row">
                      <button type="button" className="cnw-button cnw-button-primary cnw-button-small"
                        disabled={busy || name.trim().length === 0 || prompt.trim().length === 0}
                        onClick={() => { void save() }}>
                        {editingId === null ? t('addTemplate') : t('saveTemplate')}
                      </button>
                      {editingId !== null && (
                        <button type="button" className="cnw-button cnw-button-small" disabled={busy}
                          onClick={reset}>
                          {t('cancel')}
                        </button>
                      )}
                    </div>
                  </div>
                </section>
              </>
            )}
      </div>
    </main>
  )
}

/** Modal fallback for typing or picking a working directory when the native chooser is unavailable. */
export function AddDirectoryDialog(props: BaseProps): ReactElement | null {
  const { t, actions, useWorkbench } = props
  const state = useWorkbench(snapshot => snapshot)
  const templates = props.usePrompts(snapshot => snapshot)
  const [path, setPath] = useState('')
  const [localError, setLocalError] = useState('')

  useEffect(() => {
    if (!state.addDialogOpen) {
      setPath('')
      setLocalError('')
    }
  }, [state.addDialogOpen])

  if (state.mode !== 'canness') return null
  if (!state.addDialogOpen) return (
    <div className="cnw-toasts">
      <Toast error={state.error} notice={state.notice} closeLabel={t('dismiss')} />
      <Toast error={templates.error} notice={templates.notice} closeLabel={t('dismiss')} />
    </div>
  )
  const busy = state.adding
  const message = localError.length > 0 ? localError : state.error

  const choose = async (): Promise<void> => {
    setLocalError('')
    const picked = await actions.pickDirectoryPath()
    if (picked === null) return
    setPath(picked)
    await actions.addDirectoryFromPath(picked)
  }
  const submit = async (): Promise<void> => {
    if (path.trim().length === 0) {
      setLocalError(t('addDirectoryPath'))
      return
    }
    setLocalError('')
    await actions.addDirectoryFromPath(path)
  }

  return (
    <Modal title={t('addDirectoryTitle')} close={actions.closeAddDialog} busy={busy}>
        <p className="cnw-card-hint">{t('addDirectoryHint')}</p>
        <label className="cnw-field">
          <span className="cnw-field-label">{t('addDirectoryPath')}</span>
          <input className="cnw-input" autoFocus value={path} disabled={busy}
            placeholder={t('addDirectoryPathPlaceholder')}
            onChange={(event) => { setPath(event.target.value) }}
            onKeyDown={(event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) void submit() }} />
        </label>
        {message.length > 0 && <Feedback kind="error">{message}</Feedback>}
        <div className="cnw-modal-actions">
          <button type="button" className="cnw-button" disabled={busy} onClick={() => { void choose() }}>
            {t('chooseFolder')}
          </button>
          <div className="cnw-spacer" />
          <button type="button" className="cnw-button" disabled={busy} onClick={actions.closeAddDialog}>
            {t('addDirectoryCancel')}
          </button>
          <button type="button" className="cnw-button cnw-button-primary" disabled={busy || path.trim().length === 0}
            onClick={() => { void submit() }}>
            {t('addDirectoryConfirm')}
          </button>
        </div>
    </Modal>
  )
}

/** Icon component for the native sidebar's CANNESS entry. */
export function CannessPanelIcon({ size = 16 }: { size?: number; active?: boolean } = {}): ReactElement {
  return <CannessMark size={size} />
}

export type { WorkbenchLocaleKey }

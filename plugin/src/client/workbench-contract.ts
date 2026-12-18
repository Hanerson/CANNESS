/** Shared injection face for the CANNESS workbench UI. */

import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { WorkbenchClient, WorkbenchMode, WorkbenchUiState } from './workbench-client.ts'
import type { PromptClient, PromptUiState } from './prompt-client.ts'

export interface WorkbenchActions {
  enterWorkbench(): void
  exitToNative(): void
  openOverview(): void
  openTasks(): void
  openHistory(): void
  startNewTask(): void
  setComposerText(text: string): void
  selectWorkspace(workspaceId: string): void
  selectModel(id: string): void
  openSession(sessionId: string): void
  deleteSession(sessionId: string): Promise<boolean>
  newSession(workspaceId?: string): Promise<boolean>
  addDirectory(): Promise<boolean>
  openAddDialog(): void
  closeAddDialog(): void
  pickDirectoryPath(): Promise<string | null>
  addDirectoryFromPath(path: string): Promise<boolean>
  launch(prompt: string): Promise<boolean>
  openConfig(): void
  openTemplates(): void
  toggleSidebar(): void
  refresh(): Promise<void>
  setMode(mode: WorkbenchMode): void
  activateTemplate(id: string): Promise<boolean>
  createTemplate(name: string, prompt: string): Promise<boolean>
  updateTemplate(id: string, name: string, prompt: string): Promise<boolean>
  removeTemplate(id: string): Promise<boolean>
}

export interface WorkbenchFace {
  hooks: {
    workbench: SnapshotStore<WorkbenchUiState>
    prompts: SnapshotStore<PromptUiState>
  }
  actions: WorkbenchActions
}

/** Build the one stable face every workbench slot component receives. */
export function createWorkbenchFace(workbench: WorkbenchClient, prompts: PromptClient): WorkbenchFace {
  return {
    hooks: {
      workbench: workbench.store,
      prompts: prompts.store,
    },
    actions: {
      enterWorkbench: () => { workbench.enterWorkbench() },
      exitToNative: () => { workbench.exitToNative() },
      openOverview: () => { workbench.openOverview() },
      openTasks: () => { workbench.openTasks() },
      openHistory: () => { workbench.openHistory() },
      startNewTask: () => { workbench.startNewTask() },
      setComposerText: (text) => { workbench.setComposerText(text) },
      selectWorkspace: (workspaceId) => { workbench.selectWorkspace(workspaceId) },
      selectModel: id => { workbench.selectModel(id) },
      openSession: (sessionId) => { workbench.openSession(sessionId) },
      deleteSession: sessionId => workbench.deleteSession(sessionId),
      newSession: workspaceId => workbench.newSession(workspaceId),
      addDirectory: () => workbench.addDirectory(),
      openAddDialog: () => { workbench.openAddDialog() },
      closeAddDialog: () => { workbench.closeAddDialog() },
      pickDirectoryPath: () => workbench.pickDirectoryPath(),
      addDirectoryFromPath: path => workbench.addDirectoryFromPath(path),
      launch: prompt => workbench.launch(prompt),
      openConfig: () => { workbench.openConfig() },
      openTemplates: () => { workbench.openTemplates() },
      toggleSidebar: () => { workbench.toggleSidebar() },
      refresh: () => workbench.refresh(),
      setMode: (mode) => { workbench.setMode(mode) },
      activateTemplate: id => prompts.activate(id),
      createTemplate: (name, prompt) => prompts.create(name, prompt),
      updateTemplate: (id, name, prompt) => prompts.update(id, name, prompt),
      removeTemplate: id => prompts.remove(id),
    },
  }
}

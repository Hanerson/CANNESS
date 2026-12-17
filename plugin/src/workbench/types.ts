/** Shared wire and storage vocabulary for the CANNESS workbench. */

/** One CANNESS-owned workspace, joined with its native DSH registration. */
export interface WorkbenchWorkspaceRef {
  workspaceId: string
  path: string
  title: string
}

/** One CANNESS-owned session and the workspace that owns it. */
export interface WorkbenchSessionRef {
  sessionId: string
  workspaceId: string
}

/** Membership snapshot returned to the browser; titles and live state stay native. */
export interface WorkbenchView {
  schemaVersion: 1
  workspaces: WorkbenchWorkspaceRef[]
  sessions: WorkbenchSessionRef[]
}

/** On-disk membership. Only ids are duplicated; native metadata is read live. */
export interface WorkbenchState {
  schemaVersion: 1
  workspaces: Array<{ workspaceId: string }>
  sessions: Array<{ sessionId: string; workspaceId: string }>
}

/** User-editable behavior template persisted under the CANNESS home. */
export interface PromptTemplateRecord {
  id: string
  name: string
  prompt: string
  createdAt: string
  updatedAt: string
}

/** Template as presented to the browser. The built-in base is never stored. */
export interface PromptTemplateView {
  id: string
  name: string
  prompt: string
  builtIn: boolean
  editable: boolean
  deletable: boolean
  createdAt?: string
  updatedAt?: string
}

/** Prompt-template catalogue with the currently selected strategy id. */
export interface PromptTemplatesView {
  base: PromptTemplateView
  templates: PromptTemplateView[]
  activeId: string
}

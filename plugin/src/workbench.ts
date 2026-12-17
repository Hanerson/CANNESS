/**
 * Host half of the CANNESS workbench.
 *
 * This entry owns three pieces of host state that must exist without an open
 * browser session: which native workspaces/sessions belong to CANNESS, the
 * user-editable behavior templates, and the per-agent system-prompt binding.
 * Routes are mounted on the composition's web server; membership validation
 * reads the native Workspace and Session services rather than duplicating them.
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
// Type-only: Context.agents and the agent lifecycle events.
import type {} from '@deepseek-ai/dsh-agent'
// Type-only: Context.systemPrompt on each agent scope.
import type {} from '@deepseek-ai/dsh-system-prompt'
import { dshHome } from './cannlab/tokens.js'
import { PromptTemplateStore } from './workbench/prompt-store.js'
import { SystemPromptPolicy } from './workbench/prompt-policy.js'
import { registerCannessSystemPrompt } from './workbench/prompt-runtime.js'
import { WorkbenchError, WorkbenchStore, workbenchView } from './workbench/store.js'
import type { WorkbenchView } from './workbench/types.js'

/** Cordis function-plugin name. */
export const name = 'canness-workbench'

/** The route carrier, the agent registry, and the prompt registry are required. */
export const inject = ['webServer', 'agents', 'systemPrompt']

/** Membership and behavior-template routes. */
export const WORKBENCH_PATH = '/canness/workbench'
export const PROMPTS_PATH = '/canness/prompts'

const MAX_BODY_BYTES = 256 * 1024

interface WebServerLike {
  register(route: {
    kind: 'exact' | 'prefix'
    path: string
    handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
  }): () => void
}

interface ConnectionLike {
  requestRejection(request: { readonly headers: IncomingMessage['headers'] }): 401 | 403 | undefined
}

interface NativeWorkspace {
  readonly workspaceId: string
  readonly path: string
  readonly title: string
  readonly sessionIds: readonly string[]
}

interface WorkspaceFollowFrame {
  readonly type: string
  readonly value?: { readonly items: readonly NativeWorkspace[] } | undefined
}

interface WorkspaceControllerLike {
  follow(signal: AbortSignal): AsyncIterable<WorkspaceFollowFrame>
}

interface SessionObservationLike extends Disposable {
  readonly header: { readonly id: string; readonly cwd?: string }
  readonly projections?: { readonly values?: { readonly workingDirectory?: string } } | undefined
}

interface SessionQueryLike {
  observeSession(sessionId: string, options?: { readonly signal?: AbortSignal }): Promise<SessionObservationLike>
}

interface HostAdapter {
  listWorkspaces(): Promise<readonly NativeWorkspace[]>
  readSession(sessionId: string): Promise<{ sessionId: string; cwd: string } | undefined>
}

function pathKey(value: string): string {
  let canonical = resolve(value)
  try {
    canonical = realpathSync(canonical)
  } catch {
    // A removed directory still gets a stable comparison key.
  }
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical
}

/** Resolve the native workspace/session services for one request. */
function hostAdapter(ctx: Context): HostAdapter {
  const controller = ctx.get('workspaceController') as WorkspaceControllerLike | undefined
  const query = ctx.get('sessionQuery') as SessionQueryLike | undefined
  if (controller === undefined || query === undefined) {
    throw new WorkbenchError('host-not-ready', 'DSH 工作区或会话服务尚未就绪，请稍后重试。', 503)
  }

  const listWorkspaces = async (): Promise<readonly NativeWorkspace[]> => {
    const abort = new AbortController()
    try {
      for await (const frame of controller.follow(abort.signal)) {
        if (frame.type === 'baseline' && frame.value !== undefined) return frame.value.items
      }
      throw new WorkbenchError('host-not-ready', 'DSH 没有返回工作区基线。', 503)
    } finally {
      abort.abort()
    }
  }

  const readSession = async (sessionId: string): Promise<{ sessionId: string; cwd: string } | undefined> => {
    let observation: SessionObservationLike | undefined
    try {
      observation = await query.observeSession(sessionId)
      const cwd = observation.projections?.values?.workingDirectory ?? observation.header.cwd
      if (typeof cwd !== 'string' || cwd.length === 0 || observation.header.id !== sessionId) return undefined
      return { sessionId, cwd }
    } catch {
      return undefined
    } finally {
      observation?.[Symbol.dispose]?.()
    }
  }

  return { listWorkspaces, readSession }
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(payload))
}

function sendMethodNotAllowed(res: ServerResponse, allow: 'GET' | 'POST'): void {
  res.statusCode = 405
  res.setHeader('allow', allow)
  res.end()
}

async function readJsonBody(req: IncomingMessage): Promise<
  { ok: true; value: unknown } | { ok: false; status: number; message: string }
> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string)
    size += buffer.length
    if (size > MAX_BODY_BYTES) {
      req.destroy()
      return { ok: false, status: 413, message: 'request body is too large' }
    }
    chunks.push(buffer)
  }
  if (size === 0) return { ok: false, status: 400, message: 'request body is empty' }
  try {
    return { ok: true, value: JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown }
  } catch {
    return { ok: false, status: 400, message: 'request body is not valid JSON' }
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function stringField(value: Record<string, unknown>, key: string): string | undefined {
  const field = value[key]
  return typeof field === 'string' && field.length > 0 ? field : undefined
}

function failure(error: unknown): { status: number; code: string; message: string } {
  if (error instanceof WorkbenchError) {
    return { status: error.status, code: error.code, message: error.message }
  }
  return {
    status: 500,
    code: 'workbench-failed',
    message: error instanceof Error ? error.message : 'CANNESS 工作台操作失败。',
  }
}

async function currentView(ctx: Context, workbench: WorkbenchStore): Promise<WorkbenchView> {
  const adapter = hostAdapter(ctx)
  const native = await adapter.listWorkspaces()
  return workbenchView(workbench, native.map(item => ({
    workspaceId: item.workspaceId,
    path: item.path,
    title: item.title,
  })))
}

/**
 * Register the web routes and per-agent prompt binding.
 * @param ctx - the Host plugin context.
 */
export function apply(ctx: Context): void {
  const root = join(dshHome(), 'canness')
  const workbench = new WorkbenchStore(join(root, 'workbench.json'))
  const prompts = new PromptTemplateStore(join(root, 'prompt-templates.json'))
  const policy = new SystemPromptPolicy(prompts)

  ctx.effect(
    () => registerCannessSystemPrompt(ctx, workbench, policy),
    'canness-workbench: system prompt binding',
  )

  const webServer = (): WebServerLike => Reflect.get(ctx, 'webServer') as WebServerLike
  const rejected = (req: IncomingMessage, res: ServerResponse): boolean => {
    const connection = ctx.get('connection') as ConnectionLike | undefined
    const rejection = connection === undefined ? 401 : connection.requestRejection(req)
    if (rejection === undefined) return false
    res.statusCode = rejection
    res.end()
    return true
  }

  ctx.effect(() => {
    const server = webServer()
    const offWorkbench = server.register({
      kind: 'exact',
      path: WORKBENCH_PATH,
      handler: async (req, res) => {
        if (rejected(req, res)) return
        if (req.method === 'GET') {
          try {
            sendJson(res, 200, await currentView(ctx, workbench))
          } catch (error) {
            const result = failure(error)
            sendJson(res, result.status, { error: result.code, message: result.message })
          }
          return
        }
        if (req.method !== 'POST') {
          sendMethodNotAllowed(res, 'GET')
          return
        }
        const body = await readJsonBody(req)
        if (!body.ok) {
          sendJson(res, body.status, { error: 'invalid-body', message: body.message })
          return
        }
        const input = record(body.value)
        if (input === undefined) {
          sendJson(res, 400, { error: 'invalid-body', message: 'request body must be an object' })
          return
        }
        try {
          const action = stringField(input, 'action')
          const workspaceId = stringField(input, 'workspaceId')
          const sessionId = stringField(input, 'sessionId')
          if (action === 'register-workspace') {
            if (workspaceId === undefined) throw new WorkbenchError('invalid-workspace', '缺少工作区 id。')
            const native = await hostAdapter(ctx).listWorkspaces()
            if (!native.some(item => item.workspaceId === workspaceId)) {
              throw new WorkbenchError('unknown-workspace', 'DSH 中不存在该工作区。', 404)
            }
            workbench.addWorkspace(workspaceId)
          } else if (action === 'register-session') {
            if (workspaceId === undefined || sessionId === undefined) {
              throw new WorkbenchError('invalid-session', '缺少工作区或会话 id。')
            }
            if (!workbench.hasWorkspace(workspaceId)) {
              throw new WorkbenchError('unknown-workspace', '请先把该工作区加入 CANNESS。', 409)
            }
            const adapter = hostAdapter(ctx)
            const native = await adapter.listWorkspaces()
            const workspace = native.find(item => item.workspaceId === workspaceId)
            if (workspace === undefined) {
              throw new WorkbenchError('unknown-workspace', 'DSH 中不存在该工作区。', 404)
            }
            const session = await adapter.readSession(sessionId)
            if (session === undefined) {
              throw new WorkbenchError('unknown-session', 'DSH 中不存在该会话。', 404)
            }
            if (pathKey(session.cwd) !== pathKey(workspace.path)) {
              throw new WorkbenchError('session-workspace-mismatch', '该会话的工作目录不属于所选工作区。', 409)
            }
            workbench.recordSession(workspaceId, sessionId)
          } else if (action === 'remove-workspace') {
            if (workspaceId === undefined) throw new WorkbenchError('invalid-workspace', '缺少工作区 id。')
            workbench.removeWorkspace(workspaceId)
          } else if (action === 'remove-session') {
            if (sessionId === undefined) throw new WorkbenchError('invalid-session', '缺少会话 id。')
            workbench.removeSession(sessionId)
          } else {
            throw new WorkbenchError('invalid-action', '不支持的工作台操作。')
          }
          sendJson(res, 200, await currentView(ctx, workbench))
        } catch (error) {
          const result = failure(error)
          sendJson(res, result.status, { error: result.code, message: result.message })
        }
      },
    })

    const offPrompts = server.register({
      kind: 'exact',
      path: PROMPTS_PATH,
      handler: async (req, res) => {
        if (rejected(req, res)) return
        if (req.method === 'GET') {
          sendJson(res, 200, policy.view())
          return
        }
        if (req.method !== 'POST') {
          sendMethodNotAllowed(res, 'GET')
          return
        }
        const body = await readJsonBody(req)
        if (!body.ok) {
          sendJson(res, body.status, { error: 'invalid-body', message: body.message })
          return
        }
        const input = record(body.value)
        if (input === undefined) {
          sendJson(res, 400, { error: 'invalid-body', message: 'request body must be an object' })
          return
        }
        try {
          const action = stringField(input, 'action')
          if (action === 'create') {
            const name = stringField(input, 'name')
            const prompt = stringField(input, 'prompt')
            if (name === undefined || prompt === undefined) {
              throw new WorkbenchError('invalid-template', '模板名称和内容都不能为空。')
            }
            prompts.create(name, prompt)
          } else if (action === 'update') {
            const id = stringField(input, 'id')
            const name = stringField(input, 'name')
            const prompt = stringField(input, 'prompt')
            if (id === undefined || name === undefined || prompt === undefined) {
              throw new WorkbenchError('invalid-template', '缺少模板 id、名称或内容。')
            }
            prompts.update(id, name, prompt)
          } else if (action === 'remove') {
            const id = stringField(input, 'id')
            if (id === undefined) throw new WorkbenchError('invalid-template', '缺少模板 id。')
            prompts.remove(id)
          } else if (action === 'activate') {
            const id = stringField(input, 'id')
            if (id === undefined) throw new WorkbenchError('invalid-template', '缺少模板 id。')
            prompts.activate(id)
          } else {
            throw new WorkbenchError('invalid-action', '不支持的模板操作。')
          }
          sendJson(res, 200, policy.view())
        } catch (error) {
          const result = failure(error)
          sendJson(res, result.status, { error: result.code, message: result.message })
        }
      },
    })

    return () => {
      offWorkbench()
      offPrompts()
    }
  }, 'canness-workbench: http routes')
}

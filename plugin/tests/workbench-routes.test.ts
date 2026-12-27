/** Host workbench/prompt routes against a real local HTTP listener. */

import { createServer } from 'node:http'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { CANNESS_BASE_PROMPT } from '../src/workbench/base-prompt.js'
import { apply, PROMPTS_PATH, WORKBENCH_PATH } from '../src/workbench.js'

interface Route {
  kind: 'exact' | 'prefix'
  path: string
  auth?: 'required'
  handler: (req: unknown, res: unknown, peer?: { principal: { kind: string } }) => void | Promise<void>
}

interface Composition {
  base: string
  close: () => Promise<void>
  requests: Array<{ path: string; method: string; body: string }>
  routes: Route[]
}

const OWNER = { principal: { kind: 'owner' } } as const

const cleanups: Array<() => Promise<void>> = []

type NativeWorkspaceFixture = {
  workspaceId: string
  path: string
  title: string
  sessionIds: string[]
}

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.()
})

function workspacePath(name: string): string {
  return join(tmpdir(), `canness-workbench-${name}`)
}

function fakeCtx(native: NativeWorkspaceFixture[] = [
  { workspaceId: 'w1', path: workspacePath('a'), title: '工作区 A', sessionIds: ['s1'] },
  { workspaceId: 'w2', path: workspacePath('b'), title: '工作区 B', sessionIds: ['s2'] },
]): { ctx: Context; routes: Route[] } {
  const routes: Route[] = []
  const workspaceA = workspacePath('a')
  const workspaceB = workspacePath('b')
  const cwds = new Map([['s1', workspaceA], ['s2', workspaceB]])
  const webServer = {
    register(route: Route) {
      routes.push(route)
      return () => {
        const index = routes.indexOf(route)
        if (index >= 0) routes.splice(index, 1)
      }
    },
  }
  const workspaceController = {
    follow: async function* () {
      yield { type: 'baseline', value: { items: native } }
    },
  }
  const sessionQuery = {
    observeSession: async (sessionId: string) => {
      const cwd = cwds.get(sessionId)
      if (cwd === undefined) throw new Error('unknown session')
      return {
        header: { id: sessionId, cwd },
        [Symbol.dispose]: () => {},
      }
    },
  }
  const ctx = {
    webServer,
    agents: { list: () => [] },
    on: () => () => {},
    effect<T>(fn: () => T): T {
      return fn()
    },
    get(name: string) {
      if (name === 'workspaceController') return workspaceController
      if (name === 'sessionQuery') return sessionQuery
      return undefined
    },
  }
  return { ctx: ctx as unknown as Context, routes }
}

async function serve(native?: NativeWorkspaceFixture[]): Promise<Composition> {
  process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'canness-workbench-home-'))
  const { ctx, routes } = fakeCtx(native)
  apply(ctx)
  const requests: Composition['requests'] = []
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname
    const route = routes.find(candidate => candidate.kind === 'exact'
      ? candidate.path === path
      : path === candidate.path || path.startsWith(`${candidate.path}/`))
    if (route === undefined) {
      res.statusCode = 404
      res.end()
      return
    }
    requests.push({ path, method: req.method ?? '', body: '' })
    void route.handler(req, res, OWNER)
  })
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve) })
  const { port } = server.address() as AddressInfo
  const composition: Composition = {
    base: `http://127.0.0.1:${String(port)}`,
    requests,
    routes,
    close: async () => { await new Promise<void>(resolve => { server.close(() => { resolve() }) }) },
  }
  cleanups.push(composition.close)
  return composition
}

async function postJson(base: string, path: string, body: Record<string, unknown>): Promise<{ status: number; value: Record<string, unknown> }> {
  const response = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: response.status, value: await response.json() as Record<string, unknown> }
}

describe('CANNESS workbench Host routes', () => {
  it('registers CANNESS workspaces and sessions and validates their native relation', async () => {
    const { base } = await serve()
    const initial = await (await fetch(`${base}${WORKBENCH_PATH}`)).json() as { workspaces: unknown[]; sessions: unknown[] }
    expect(initial).toEqual({ schemaVersion: 1, workspaces: [], sessions: [] })

    const added = await postJson(base, WORKBENCH_PATH, { action: 'register-workspace', workspaceId: 'w1' })
    expect(added.status).toBe(200)
    expect((added.value.workspaces as Array<{ workspaceId: string }>).map(item => item.workspaceId)).toEqual(['w1'])

    const registered = await postJson(base, WORKBENCH_PATH, { action: 'register-session', workspaceId: 'w1', sessionId: 's1' })
    expect(registered.status).toBe(200)
    expect(registered.value.sessions).toEqual([{ sessionId: 's1', workspaceId: 'w1' }])

    // Same membership is idempotent.
    const repeated = await postJson(base, WORKBENCH_PATH, { action: 'register-session', workspaceId: 'w1', sessionId: 's1' })
    expect(repeated.status).toBe(200)
    expect(repeated.value.sessions).toHaveLength(1)

    // A session owned by another native workspace is refused.
    const mismatch = await postJson(base, WORKBENCH_PATH, { action: 'register-session', workspaceId: 'w1', sessionId: 's2' })
    expect(mismatch.status).toBe(409)
    expect(mismatch.value.error).toBe('session-workspace-mismatch')

    // A session unknown to DSH is refused.
    const unknown = await postJson(base, WORKBENCH_PATH, { action: 'register-session', workspaceId: 'w1', sessionId: 'missing' })
    expect(unknown.status).toBe(404)
    expect(unknown.value.error).toBe('unknown-session')
  })

  it('uses native workspace membership instead of requiring the session cwd to match the main directory', async () => {
    const { base } = await serve([
      { workspaceId: 'w1', path: workspacePath('new-main'), title: '工作区 A', sessionIds: ['s1'] },
    ])

    expect((await postJson(base, WORKBENCH_PATH, { action: 'register-workspace', workspaceId: 'w1' })).status).toBe(200)
    const registered = await postJson(base, WORKBENCH_PATH, {
      action: 'register-session', workspaceId: 'w1', sessionId: 's1',
    })
    expect(registered.status).toBe(200)
    expect(registered.value.sessions).toEqual([{ sessionId: 's1', workspaceId: 'w1' }])
  })

  it('rejects base mutations through the route while allowing custom templates and switching', async () => {
    const { base } = await serve()
    const initial = await (await fetch(`${base}${PROMPTS_PATH}`)).json() as {
      base: { id: string; prompt: string; builtIn: boolean; editable: boolean; deletable: boolean }
      templates: unknown[]
      activeId: string
    }
    expect(initial.base).toMatchObject({
      id: 'base',
      prompt: CANNESS_BASE_PROMPT,
      builtIn: true,
      editable: false,
      deletable: false,
    })
    expect(initial.templates).toEqual([])
    expect(initial.activeId).toBe('base')

    const updateBase = await postJson(base, PROMPTS_PATH, { action: 'update', id: 'base', name: 'x', prompt: 'y' })
    expect(updateBase.status).toBe(403)
    expect(updateBase.value.error).toBe('builtin-immutable')
    const removeBase = await postJson(base, PROMPTS_PATH, { action: 'remove', id: 'base' })
    expect(removeBase.status).toBe(403)
    expect(removeBase.value.error).toBe('builtin-immutable')

    const created = await postJson(base, PROMPTS_PATH, { action: 'create', name: '性能优先', prompt: '优先给出性能证据。' })
    expect(created.status).toBe(200)
    const template = (created.value.templates as Array<{ id: string; name: string; prompt: string }>)[0]!
    expect(template).toMatchObject({ name: '性能优先', prompt: '优先给出性能证据。' })

    const activated = await postJson(base, PROMPTS_PATH, { action: 'activate', id: template.id })
    expect(activated.status).toBe(200)
    expect(activated.value.activeId).toBe(template.id)

    const updated = await postJson(base, PROMPTS_PATH, { action: 'update', id: template.id, name: '性能优先 2', prompt: '新内容' })
    expect(updated.status).toBe(200)
    expect((updated.value.templates as Array<{ name: string; prompt: string }>)[0]).toMatchObject({ name: '性能优先 2', prompt: '新内容' })

    const removed = await postJson(base, PROMPTS_PATH, { action: 'remove', id: template.id })
    expect(removed.status).toBe(200)
    expect(removed.value.templates).toEqual([])
    expect(removed.value.activeId).toBe('base')
  })

  it('requires authenticated owner requests on both routes', async () => {
    const { routes } = await serve()
    expect(routes).toHaveLength(2)
    expect(routes.every(route => route.auth === 'required')).toBe(true)
    const route = routes.find(candidate => candidate.path === WORKBENCH_PATH)!
    const viewer = { statusCode: 200, setHeader() {}, end: () => {} }
    await route.handler({ method: 'GET' }, viewer, { principal: { kind: 'viewer' } })
    expect(viewer.statusCode).toBe(403)
    const anonymous = { statusCode: 200, setHeader() {}, end: () => {} }
    await route.handler({ method: 'GET' }, anonymous)
    expect(anonymous.statusCode).toBe(401)
  })
})

import { expect, it, vi } from 'vitest'
import { WorkbenchClient } from '../src/client/workbench-client.ts'

function setup() {
  const archivedSessionIds: string[] = []
  const archiveSession = vi.fn(async (id: string) => { archivedSessionIds.push(id) })
  const workspace = { workspaceId: 'w', title: 'demo', path: '/demo' }
  const row = { sessionId: 'owned', title: 'task', blank: false, running: false, updatedAt: 0 }
  const client = new WorkbenchClient({
    uiWorkspace: { archiveSession },
    layout: { panelInfo: { getSnapshot: () => ({ activePanelId: 'canness-history' }) } },
    sessions: { list: { getSnapshot: () => ({ byId: { owned: { ...row, retainedBy: { mainView: 1 } } } }) } },
    workspaces: { list: { getSnapshot: () => ({ items: [workspace], archivedSessionIds }) } },
  } as unknown as ConstructorParameters<typeof WorkbenchClient>[0])
  client.store.set({ ...client.store.getSnapshot(), activeSessionId: 'owned', selectedWorkspaceId: 'w',
    membership: { schemaVersion: 1, workspaces: [workspace], sessions: [{ workspaceId: 'w', sessionId: 'owned' }] },
    workspaces: [{ ...workspace, sessions: [row] }],
  })
  return { client, archiveSession }
}

it('archives only a visible CANNESS session once and preserves membership for restoration', async () => {
  const { client, archiveSession } = setup()
  expect(await client.deleteSession('native')).toBe(false)
  const request = client.deleteSession('owned')
  expect(await client.deleteSession('owned')).toBe(false)
  expect(await request).toBe(true)
  expect(await client.deleteSession('owned')).toBe(false)
  expect(archiveSession.mock.calls).toEqual([['owned']])
  expect(client.store.getSnapshot()).toMatchObject({ activeSessionId: '', busy: false,
    workspaces: [{ sessions: [] }], membership: { sessions: [{ sessionId: 'owned' }] } })
})

it('keeps the session visible when the host refuses to archive', async () => {
  const { client, archiveSession } = setup()
  archiveSession.mockRejectedValueOnce(new Error('still running'))
  expect(await client.deleteSession('owned')).toBe(false)
  expect(client.store.getSnapshot()).toMatchObject({ activeSessionId: 'owned', busy: false,
    error: 'still running', workspaces: [{ sessions: [{ sessionId: 'owned' }] }] })
})

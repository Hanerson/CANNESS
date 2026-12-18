import { expect, it, vi } from 'vitest'
import { WorkbenchClient } from '../src/client/workbench-client.ts'

async function setup() {
  const submit = vi.fn()
  const release = vi.fn()
  const selectModel = vi.fn(async () => ({ ok: true }))
  const groups = ['one', 'two'].map(id => ({ id, name: id, models: [{ id: 'm', name: 'Model' }] }))
  const client = new WorkbenchClient({
    remote: { models: { catalog: async () => ({ ok: true, value: { groups } }) }, session: { selectModel } },
    sessions: { create: async () => 'new', retain: () => ({ ready: Promise.resolve({ ctx: {} }), release }) },
    conversation: { input: { for: () => ({ submit }), requestDraftInitialization: () => 'applied' } },
  } as unknown as ConstructorParameters<typeof WorkbenchClient>[0])
  Object.assign(client, { registerSession: vi.fn(), openOwned: vi.fn() })
  client.store.set({ ...client.store.getSnapshot(), composerText: 'run', selectedWorkspaceId: 'w',
    workspaces: [{ workspaceId: 'w', title: 'demo', path: '/demo', sessions: [] }] })
  await client.refreshModels()
  const models = client.store.getSnapshot().models
  expect(models[0]!.id).not.toBe(models[1]!.id)
  client.selectModel(models[1]!.id)
  return { client, submit, release, selectModel }
}

it('waits for the selected provider and model before submitting the first message', async () => {
  const { client, submit, selectModel } = await setup()
  const pending = Promise.withResolvers<{ ok: boolean }>()
  selectModel.mockReturnValueOnce(pending.promise)
  const launch = client.launch('run')
  await vi.waitFor(() => expect(selectModel).toHaveBeenCalledWith({ sessionId: 'new', provider: 'two', model: 'm' }))
  expect(submit).not.toHaveBeenCalled()
  pending.resolve({ ok: true })
  expect(await launch).toBe(true)
  expect(submit).toHaveBeenCalledOnce()
})

it('keeps the composer draft and releases the session when selection fails', async () => {
  const { client, submit, selectModel, release } = await setup()
  selectModel.mockResolvedValueOnce({ ok: false, error: { message: 'Unavailable' } } as { ok: boolean })
  expect(await client.launch('run')).toBe(false)
  expect(submit).not.toHaveBeenCalled()
  expect(release).toHaveBeenCalledOnce()
  expect(client.store.getSnapshot()).toMatchObject({ composerText: 'run', busy: false, error: 'Unavailable' })
})

it('leaves the native default untouched when no model is selected', async () => {
  const { client, selectModel, submit } = await setup()
  client.selectModel('')
  expect(await client.launch('run')).toBe(true)
  expect(selectModel).not.toHaveBeenCalled()
  expect(submit).toHaveBeenCalledOnce()
})

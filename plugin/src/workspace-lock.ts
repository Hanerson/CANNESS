import { randomUUID } from 'node:crypto'
import { closeSync, linkSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { canonicalWorkspace } from './workspace.js'

/** How long a second process waits before refusing a live holder. A live pid is never stale. */
const LONG_HOLD_MS = 2_000
const nests = new Map<string, number>()

interface LockRecord {
  pid: number
  token: string
  at: string
}

function lockPath(workspace: string): string {
  return join(canonicalWorkspace(workspace), '.canness', 'write.lock')
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function readLock(path: string): LockRecord | null {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<LockRecord>
    if (typeof parsed.pid !== 'number' || typeof parsed.token !== 'string' || typeof parsed.at !== 'string') return null
    return { pid: parsed.pid, token: parsed.token, at: parsed.at }
  } catch {
    return null
  }
}

function lockAge(record: LockRecord): number {
  const at = Date.parse(record.at)
  return Number.isFinite(at) ? Date.now() - at : Number.POSITIVE_INFINITY
}

function pause(ms: number): void {
  const shared = new SharedArrayBuffer(4)
  Atomics.wait(new Int32Array(shared), 0, 0, ms)
}

/** Serialize stale-lock removal and recheck the record while holding the guard. */
function recoverDeadLock(path: string, token: string): void {
  const guard = `${path}.recovery`
  let handle: number
  try {
    handle = openSync(guard, 'wx')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return
    throw error
  }
  try {
    const current = readLock(path)
    if (current?.token === token && !pidAlive(current.pid)) rmSync(path, { force: true })
  } finally {
    closeSync(handle)
    rmSync(guard, { force: true })
  }
}

/**
 * Hold the workspace write lock.
 *
 * `exclusive` is the long critical section (a formal evaluation or spec submit).
 * A second writer is refused, so one remaining budget cannot start two attempts.
 * `nested` is a state write from the owner of that section. Only a dead owner's
 * lock is removed, and that does not reset the budget. A live pid keeps the
 * lock however old its timestamp is. The returned function releases this token only.
 */
export function acquireWorkspace(workspace: string, mode: 'exclusive' | 'nested' = 'exclusive'): () => void {
  const key = canonicalWorkspace(workspace)
  const depth = nests.get(key) ?? 0
  if (mode === 'nested' && depth > 0) {
    nests.set(key, depth + 1)
    return () => { nests.set(key, depth) }
  }
  if (mode === 'exclusive' && depth > 0) {
    throw new Error('workspace is already being evaluated in this process. The evaluation budget was not changed.')
  }
  const path = lockPath(key)
  mkdirSync(dirname(path), { recursive: true })
  const token = randomUUID()
  const candidate = `${path}.${token}.pending`
  const deadline = performance.now() + LONG_HOLD_MS
  try {
    writeFileSync(candidate, JSON.stringify({ pid: process.pid, token, at: new Date().toISOString() }), { flag: 'wx' })
    for (;;) {
      try {
        // Publish a complete immutable record in one operation.
        linkSync(candidate, path)
        break
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        const record = readLock(path)
        if (performance.now() >= deadline) {
          throw new Error('workspace lock or recovery guard could not be acquired. Verify that no CANNESS process owns it before clearing an unreadable lock or abandoned recovery guard. The evaluation budget was not changed.')
        }
        if (record !== null) {
          if (!pidAlive(record.pid)) recoverDeadLock(path, record.token)
          else if (lockAge(record) > LONG_HOLD_MS) {
            throw new Error('workspace is in use by another CANNESS process. The evaluation budget was not changed.')
          }
        }
        pause(20)
      }
    }
  } finally {
    try {
      rmSync(candidate, { force: true })
    } catch {
      // The unpublished name is unique and does not affect lock ownership.
    }
  }
  nests.set(key, depth + 1)
  let released = false
  return () => {
    if (released) return
    released = true
    const next = (nests.get(key) ?? 1) - 1
    nests.set(key, next)
    if (next > 0) return
    try {
      const current = readLock(path)
      if (current?.token === token) rmSync(path, { force: true })
    } catch {
      // A read error is not proof that this token still owns the file.
    }
  }
}

/** Workspace directory that owns a `.canness/state.json` or generation archive path. */
export function workspaceOfStatePath(path: string): string {
  const normalized = path.replaceAll('\\', '/')
  const marker = '/.canness/'
  const index = normalized.toLowerCase().lastIndexOf(marker)
  if (index >= 0) return resolve(path.slice(0, index))
  return resolve(path, '..', '..')
}

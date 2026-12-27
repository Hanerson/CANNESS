import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-llm/types'
import { enhancementBlock, ownsSession, policyServiceName, shouldSteer, type PolicyConfig, type TaskState } from './policy.js'
import { readPersistedState, saveState } from './state-file.js'
import { resolveWorkspace, statePath } from './workspace.js'
import { acquireWorkspace, workspaceOfStatePath } from './workspace-lock.js'

declare module '@deepseek-ai/dsh-llm/types' {
  interface MessageSourceMap {
    'canness-loop': { kind: 'canness-loop'; form: 'notice'; summary: string }
  }
}

export const name = 'canness-loop'
export const inject = [] as const

export interface Config extends PolicyConfig {
  workspace?: string
  minSteerIntervalMs?: number
  maxSteerPerReport?: number
}

export const Config: z<Config> = z.object({
  workspace: z.string().default(''),
  maxIterations: z.number().required(),
  maxCompileRetries: z.number().required(),
  negativeStreakLimit: z.number().required(),
  convergenceThreshold: z.number().required(),
  // Defaults keep the round working without the three newer policy keys.
  stallRounds: z.number().default(2),
  stallGain: z.number().default(0.03),
  stallGap: z.number().default(1.5),
  minSteerIntervalMs: z.number().default(30_000),
  maxSteerPerReport: z.number().default(3),
})

function notice(text: string) {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'canness-loop' as const, form: 'notice' as const, summary: 'retry operator' },
  })
}

/** The session identity this event carries, if the caller supplied one. */
function sessionOf(payload: unknown): string | undefined {
  const agent = (payload as { agent?: { session?: { id?: unknown } } } | undefined)?.agent
  const id = agent?.session?.id
  return typeof id === 'string' && id.length > 0 ? id : undefined
}

export function apply(ctx: Context, config: Config, now: () => number = Date.now): void {
  let warnedUnclaimed = false
  const activePolicy = (): PolicyConfig => {
    const snapshot = ctx.get?.(policyServiceName(config.workspace)) as (() => PolicyConfig) | undefined
    return snapshot?.() ?? config
  }

  /**
   * Both listeners share this guard. Driving a session requires three things at
   * once: this session owns the task, an evaluation wrote a report that still
   * owes a retry, and the policy has not stopped the loop. Any one of them
   * missing leaves the turn alone — the previous version checked only the last
   * condition and so drove every session on every turn.
   * @param payload - the event payload, which carries the agent.
   * @returns the state to steer with, or undefined to stay quiet.
   */
  let warnedState = false
  let warnedUncertain = false
  /** Set only while this process is inside `deliver`, so a synchronous re-entry is not a crash. */
  let inFlight: string | null = null
  const readState = (path: string): TaskState | undefined => {
    const read = readPersistedState(path)
    if (read.kind === 'ok') return read.state
    if (read.kind === 'missing') return undefined
    if (!warnedState) {
      warnedState = true
      const detail = read.detail
      ctx.logger?.(name)?.warn(read.kind === 'corrupt'
        ? `评测状态已损坏（${detail}）。自动续轮已暂停。请从 .canness/generations/<generation>/state.json 恢复原文件，不要删除 state.json。`
        : `评测状态暂时无法读取（${detail}）。自动续轮已暂停。恢复访问后重试，不要新建空预算。`)
    }
    return undefined
  }

  const steerable = (payload: unknown, path: string, policy: PolicyConfig): TaskState | undefined => {
    const state = readState(path)
    if (state === undefined) return undefined
    if (state.steerDelivery === 'reserved' && state.steerReservationId !== inFlight) {
      if (!warnedUncertain) {
        warnedUncertain = true
        try {
          saveState(path, { ...state, steerDelivery: 'uncertain', pendingSteer: true })
        } catch {
          // The reservation remains. The next event can retry this note.
        }
        ctx.logger?.(name)?.warn('续轮是否已经送达无法确认。请在原会话重新运行 run_evaluation，不要重置预算。')
      }
      return undefined
    }
    const session = sessionOf(payload)
    if (session !== undefined && !state.ownerSessionId && state.lastReport !== null && !warnedUnclaimed) {
      ctx.logger?.(name)?.warn('旧工作区的评测任务尚未认领。请在目标会话中重新运行 run_evaluation。')
      warnedUnclaimed = true
    }
    if (!ownsSession(state, session)) return undefined
    if (state.pendingSteer !== true) return undefined
    if (!shouldSteer(state, policy)) return undefined
    if ((state.steerCount ?? 0) >= (config.maxSteerPerReport ?? 3)) return undefined
    const previous = state.lastSteerAt ?? 0
    if (previous > 0 && now() - previous < (config.minSteerIntervalMs ?? 30_000)) return undefined
    return state
  }

  const noticeText = (state: TaskState, policy: PolicyConfig): string =>
    enhancementBlock(state, { ...policy, maxSteerPerReport: config.maxSteerPerReport })

  const hostHasNotice = (payload: unknown, decision: { messages: readonly { content: readonly { type: string; text?: string }[] }[] }, text: string): boolean => {
    const matches = (value: unknown): boolean => {
      if (!value || typeof value !== 'object') return false
      if (Array.isArray(value)) return value.some(item => matches(item))
      const record = value as { type?: unknown; text?: unknown; content?: unknown; messages?: unknown }
      if (record.type === 'text' && record.text === text) return true
      return matches(record.content) || matches(record.messages)
    }
    const payloadMessages = (payload as { messages?: unknown; agent?: { messages?: unknown } } | undefined)
    return matches(decision.messages) || matches(payloadMessages?.messages) || matches(payloadMessages?.agent?.messages)
  }

  /** Persist host-visible delivery. A failed write leaves the reservation in place. */
  const commitDelivered = (path: string, state: TaskState): void => {
    inFlight = null
    try {
      saveState(path, {
        ...state,
        pendingSteer: false,
        steerDelivery: 'delivered',
        steerReservationId: null,
        steerCount: (state.steerCount ?? 0) + 1,
        lastSteerAt: now(),
      })
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'unknown'
      ctx.logger?.(name)?.warn(`续轮已送出，但送达结果未能落盘：${detail}`)
    }
  }

  /** Reserve the debt and leave `inFlight` set so this process does not offer it twice. */
  const reserve = (path: string, state: TaskState): boolean => {
    const id = randomUUID()
    inFlight = id
    try {
      saveState(path, { ...state, steerDelivery: 'reserved', steerReservationId: id, pendingSteer: true })
      return true
    } catch (error) {
      inFlight = null
      const detail = error instanceof Error ? error.message : 'unknown'
      ctx.logger?.(name)?.warn(`续轮计数无法写入，本次不注入提示：${detail}`)
      return false
    }
  }

  /**
   * Reserve, send, then commit. A thrown host enqueue is a definite miss and
   * stays retryable. A crash after send, before the host accepts, leaves the
   * reservation. The next process marks that uncertain and does not send again.
   */
  const deliver = (path: string, state: TaskState, send: () => void): boolean => {
    if (!reserve(path, state)) return false
    try {
      send()
    } catch (error) {
      inFlight = null
      try {
        saveState(path, { ...state, steerDelivery: 'owed', steerReservationId: null, pendingSteer: true })
      } catch {
        // The reservation is still on disk, so the next process will not guess.
      }
      const detail = error instanceof Error ? error.message : 'unknown'
      ctx.logger?.(name)?.warn(`续轮通知未能入队，待办仍可重试：${detail}`)
      return false
    }
    commitDelivered(path, state)
    return true
  }

  const locked = <T>(path: string, body: () => T, fallback: T): T => {
    let release: (() => void) | undefined
    try {
      release = acquireWorkspace(workspaceOfStatePath(path), 'exclusive')
      return body()
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'unknown'
      ctx.logger?.(name)?.warn(`续轮未注入：${detail}`)
      return fallback
    } finally {
      release?.()
    }
  }

  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (decision.kind !== 'enter') return decision
    const path = statePath(resolveWorkspace(config.workspace, payload))
    return locked(path, () => {
      const policy = activePolicy()
      const current = readState(path)
      if (current !== undefined && current.pendingSteer === true && ownsSession(current, sessionOf(payload))) {
        const owed = noticeText(current, policy)
        if (hostHasNotice(payload, decision, owed)) {
          commitDelivered(path, current)
          return decision
        }
      }
      const state = steerable(payload, path, policy)
      if (state === undefined) return decision
      const text = noticeText(state, policy)
      // The appended message is an offer. It stays reserved until a later host
      // payload contains that text, or until turn-stopping's steer() returns.
      if (!reserve(path, state)) return decision
      return {
        kind: 'enter' as const,
        ...(decision.startsRequestSeries ? { startsRequestSeries: true as const } : {}),
        messages: [...decision.messages, notice(text)],
      }
    }, decision)
  })

  ctx.on('agent/turn-stopping', (payload) => {
    const path = statePath(resolveWorkspace(config.workspace, payload))
    locked(path, () => {
      const policy = activePolicy()
      const state = steerable(payload, path, policy)
      if (state === undefined) return
      const agent = (payload as { agent?: { steer(message: unknown): void } }).agent
      if (agent === undefined || typeof agent.steer !== 'function') return
      deliver(path, state, () => {
        agent.steer(notice(enhancementBlock(state, { ...policy, maxSteerPerReport: config.maxSteerPerReport })))
      })
    }, undefined)
  })
}

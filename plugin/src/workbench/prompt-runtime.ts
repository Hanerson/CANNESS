/**
 * Bind the CANNESS system-prompt policy to CANNESS-owned sessions.
 *
 * The section is registered on every live agent's scope, not globally: its text
 * provider consults the workbench membership store at assembly time and returns
 * an empty string for ordinary sessions. Empty sections disappear during render,
 * so only CANNESS sessions receive the base prompt and selected behavior
 * template.
 */

import type { Context } from '@deepseek-ai/cordis'
// Type-only: Context.agents and the `agent/created` / `agent/disposed` events.
import type {} from '@deepseek-ai/dsh-agent'
// Type-only: Context.systemPrompt, available on each agent's scoped context.
import type {} from '@deepseek-ai/dsh-system-prompt'
import type { SystemPromptPolicy } from './prompt-policy.js'
import type { WorkbenchStore } from './store.js'

/** Section identity shared by every CANNESS agent scope. */
export const CANNESS_PROMPT_SECTION = 'canness:behavior-template'

/** Placed after the deployment persona and before first-party plan/tool guidance. */
export const CANNESS_PROMPT_ORDER = 100

interface PromptAgent {
  readonly id: string
  readonly ctx: Context
}

/**
 * Attach the prompt section to current and future agents.
 * @returns a disposer that detaches every listener and scoped section.
 */
export function registerCannessSystemPrompt(
  ctx: Context,
  workbench: WorkbenchStore,
  policy: SystemPromptPolicy,
): () => void {
  const attached = new Map<string, () => void>()

  const attach = (agent: PromptAgent): void => {
    if (attached.has(agent.id)) return
    const systemPrompt = agent.ctx.systemPrompt
    if (systemPrompt === undefined) return
    const dispose = systemPrompt.section({
      name: CANNESS_PROMPT_SECTION,
      order: CANNESS_PROMPT_ORDER,
      interpolate: false,
      text: () => workbench.hasSession(agent.id) ? policy.render() : '',
    })
    attached.set(agent.id, dispose)
  }

  for (const agent of ctx.agents.list()) attach(agent)
  const stopCreated = ctx.on('agent/created', (payload) => { attach(payload.agent) })
  const stopDisposed = ctx.on('agent/disposed', (payload) => {
    const dispose = attached.get(payload.agent.id)
    if (dispose === undefined) return
    attached.delete(payload.agent.id)
    dispose()
  })

  return () => {
    stopCreated()
    stopDisposed()
    for (const dispose of attached.values()) dispose()
    attached.clear()
  }
}

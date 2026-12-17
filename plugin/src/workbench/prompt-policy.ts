/**
 * System-prompt strategy layer.
 *
 * Every template is a strategy that renders one prompt fragment. The built-in
 * base strategy is immutable and is always composed first; the user-selected
 * behavior strategy is appended when one is active. The policy itself is the
 * context that selects and composes those strategies.
 */

import { CANNESS_BASE_PROMPT } from './base-prompt.js'
import { BASE_TEMPLATE_ID } from './prompt-store.js'
import type { PromptTemplateRecord, PromptTemplatesView, PromptTemplateView } from './types.js'
import type { PromptTemplateStore } from './prompt-store.js'

/** One renderable system-prompt strategy. */
export interface PromptStrategy {
  readonly id: string
  readonly name: string
  readonly builtIn: boolean
  readonly editable: boolean
  readonly deletable: boolean
  render(): string
  view(): PromptTemplateView
}

/** The immutable built-in base template strategy. */
export class BuiltinBaseStrategy implements PromptStrategy {
  readonly id = BASE_TEMPLATE_ID
  readonly name = '基础模板'
  readonly builtIn = true
  readonly editable = false
  readonly deletable = false
  private readonly prompt = CANNESS_BASE_PROMPT

  render(): string {
    return this.prompt
  }

  view(): PromptTemplateView {
    return {
      id: this.id,
      name: this.name,
      prompt: this.prompt,
      builtIn: true,
      editable: false,
      deletable: false,
    }
  }
}

/** One user-authored behavior template. */
export class BehaviorTemplateStrategy implements PromptStrategy {
  readonly builtIn = false
  readonly editable = true
  readonly deletable = true

  constructor(private readonly record: PromptTemplateRecord) {}

  get id(): string {
    return this.record.id
  }

  get name(): string {
    return this.record.name
  }

  render(): string {
    return this.record.prompt
  }

  view(): PromptTemplateView {
    return {
      id: this.record.id,
      name: this.record.name,
      prompt: this.record.prompt,
      builtIn: false,
      editable: true,
      deletable: true,
      createdAt: this.record.createdAt,
      updatedAt: this.record.updatedAt,
    }
  }
}

/**
 * Prompt policy: base strategy plus the active user strategy.
 *
 * The base strategy cannot be selected away or mutated. Selecting `base` as the
 * active id means "base only"; selecting a custom id appends that behavior
 * strategy after the base fragment.
 */
export class SystemPromptPolicy {
  private readonly base = new BuiltinBaseStrategy()

  constructor(private readonly store: PromptTemplateStore) {}

  /** All selectable strategies, base first. */
  strategies(): PromptStrategy[] {
    return [
      this.base,
      ...this.store.list().map(record => new BehaviorTemplateStrategy(record)),
    ]
  }

  /** The catalogue the browser renders. */
  view(): PromptTemplatesView {
    return {
      base: this.base.view(),
      templates: this.store.list().map(record => new BehaviorTemplateStrategy(record).view()),
      activeId: this.store.activeId(),
    }
  }

  /** The effective CANNESS prompt for one request. */
  render(): string {
    const active = this.store.activeId()
    if (active === BASE_TEMPLATE_ID) return this.base.render()
    const record = this.store.find(active)
    if (record === undefined) return this.base.render()
    const behavior = new BehaviorTemplateStrategy(record)
    return `${this.base.render()}\n\n${behavior.render()}`
  }
}

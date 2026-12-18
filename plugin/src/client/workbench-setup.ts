/** Mount the CANNESS workbench shell, navigation model, and native-mode entry. */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import { WorkbenchClient } from './workbench-client.ts'
import { PromptClient } from './prompt-client.ts'
import { createWorkbenchFace } from './workbench-contract.ts'
import {
  AddDirectoryDialog, CannessPanelIcon, CannessSidebar, PromptTemplatesPage, WorkbenchHistoryPage,
  WorkbenchOverview, WorkbenchTasksPage,
} from './workbench-ui.tsx'
import { WORKBENCH_CSS } from './workbench-styles.ts'
import { en, WORKBENCH_NS, zh } from './workbench-locales.ts'

/**
 * Wire the workbench to the shell. The function is safe to call once; its
 * registrations and client models follow the supplied plugin context lifetime.
 */
export function setupWorkbench(ctx: ClientContext): void {
  ctx.inject(['layout', 'uiWorkspace', 'workspaces', 'sessions', 'conversation', 'remote.models', 'remote.session'], (scoped) => {
    const workbench = new WorkbenchClient(scoped)
    const prompts = new PromptClient()
    const face = createWorkbenchFace(workbench, prompts)

    scoped.effect(() => scoped.locale.register(WORKBENCH_NS, { zh, en }), 'canness-workbench: locale')
    scoped.effect(() => {
      if (typeof document === 'undefined') return () => {}
      const style = document.createElement('style')
      style.dataset.cannessWorkbench = 'workbench'
      style.textContent = WORKBENCH_CSS
      document.head.appendChild(style)
      return () => { style.remove() }
    }, 'canness-workbench: styles')
    scoped.effect(() => workbench.start(), 'canness-workbench: client model')
    scoped.effect(() => prompts.start(), 'canness-workbench: prompt client')

    // Workbench home and prompt-manager panels.
    scoped.slots.inject('main', () => scoped.slots.register({
      name: 'main',
      key: 'canness-workbench',
      locale: WORKBENCH_NS,
      inject: () => face,
    }, WorkbenchOverview))
    scoped.slots.inject('main', () => scoped.slots.register({
      name: 'main',
      key: 'canness-tasks',
      locale: WORKBENCH_NS,
      inject: () => face,
    }, WorkbenchTasksPage))
    scoped.slots.inject('main', () => scoped.slots.register({
      name: 'main',
      key: 'canness-prompts',
      locale: WORKBENCH_NS,
      inject: () => face,
    }, PromptTemplatesPage))
    scoped.slots.inject('main', () => scoped.slots.register({
      name: 'main',
      key: 'canness-history',
      locale: WORKBENCH_NS,
      inject: () => face,
    }, WorkbenchHistoryPage))
    scoped.slots.inject('shell.overlay', () => scoped.slots.register({
      name: 'shell.overlay',
      id: 'canness-add-directory',
      locale: WORKBENCH_NS,
      inject: () => face,
    }, AddDirectoryDialog))

    // Entry from the native sidebar into the CANNESS workbench.
    scoped.slots.inject('sidebar.panellist', () => scoped.slots.register({
      name: 'sidebar.panellist',
      id: 'canness-workbench',
      order: -100,
      label: 'CANNESS',
    }, CannessPanelIcon))

    // In CANNESS mode the whole native sidebar slot is replaced by the
    // plugin-owned shell. Switching modes disposes/re-registers this entry so
    // the original ui-sidebar occupant comes back untouched.
    scoped.slots.inject('sidebar', () => {
      let release: (() => void) | undefined
      const sync = (): void => {
        if (workbench.store.getSnapshot().mode === 'canness') {
          if (release === undefined) {
            release = scoped.slots.register({
              name: 'sidebar',
              priority: -100,
              locale: WORKBENCH_NS,
              inject: () => face,
            }, CannessSidebar)
          }
        } else if (release !== undefined) {
          release()
          release = undefined
        }
      }
      const stop = workbench.store.subscribe(sync)
      sync()
      return () => {
        stop()
        if (release !== undefined) {
          release()
          release = undefined
        }
      }
    })
  })
}

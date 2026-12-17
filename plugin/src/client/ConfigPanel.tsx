/** Main-panel wrapper for the existing CANNESS server configuration card. */

import type { ReactElement } from 'react'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { EvalCard } from './EvalCard.tsx'
import type { EvalCardFace } from './eval-card-controller.ts'

/** Props bound by the main keyed slot registration. */
export type ConfigPanelProps = PropsLocale<'settings.canness'> & InjectFace<EvalCardFace>

/** Render the CANNESS server/configuration card as a full main panel. */
export function ConfigPanel(props: ConfigPanelProps): ReactElement {
  return (
    <main style={{
      height: '100%',
      minHeight: 0,
      overflow: 'auto',
      boxSizing: 'border-box',
      background: 'var(--dsw-alias-bg-base)',
      color: 'var(--dsw-alias-label-primary)',
    }}>
      <div style={{ maxWidth: 780, margin: '0 auto', padding: '32px clamp(24px, 5vw, 72px) 48px' }}>
        <EvalCard {...props} />
      </div>
    </main>
  )
}

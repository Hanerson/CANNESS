/** Main-panel wrapper for the existing CANNESS server configuration card. */

import type { ReactElement } from 'react'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import { EvalCard } from './EvalCard.tsx'
import type { EvalCardFace } from './eval-card-controller.ts'

/** Props bound by the main keyed slot registration. */
export type ConfigPanelProps = PropsLocale<'settings.canness'> & InjectFace<EvalCardFace>

/** Render the CANNESS server/configuration card as a full main panel. */
export function ConfigPanel(props: ConfigPanelProps): ReactElement {
  return (
    <main className="cne-panel">
      <EvalCard {...props} />
    </main>
  )
}

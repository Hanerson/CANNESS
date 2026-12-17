/** Small self-contained icons for the CANNESS workbench UI. */
import type { ReactElement } from 'react'
import cannessMark from './assets/canness-mark.png'

interface IconProps {
  size?: number
  className?: string
}

/** CANNESS brand mark cropped from the provided logo asset. */
export function CannessMark({ size = 24, className }: IconProps): ReactElement {
  return (
    <img
      src={cannessMark}
      height={size}
      style={{ height: size, width: 'auto', display: 'block' }}
      className={`cnw-logo-mark ${className ?? ''}`}
      alt=""
      aria-hidden="true"
    />
  )
}

function strokeIcon(path: ReactElement, { size = 16, className }: IconProps): ReactElement {
  return (
    <svg width={size} height={size} viewBox="0 0 20 20" fill="none" stroke="currentColor"
      strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      {path}
    </svg>
  )
}

export const IconHome = (props: IconProps): ReactElement =>
  strokeIcon(<><path d="M3.2 9.2 10 3.4l6.8 5.8" /><path d="M5 8.4v7.8h10V8.4" /><path d="M8.4 16.2v-4.4h3.2v4.4" /></>, props)

export const IconPlus = (props: IconProps): ReactElement =>
  strokeIcon(<><path d="M10 4v12" /><path d="M4 10h12" /></>, props)

export const IconFolder = (props: IconProps): ReactElement =>
  strokeIcon(<><path d="M2.8 5.4h5l1.6 1.8h7.8v8.4H2.8z" /></>, props)

export const IconChat = (props: IconProps): ReactElement =>
  strokeIcon(<><path d="M3.2 4.4h13.6v9.2H9.2l-3.8 3v-3H3.2z" /><path d="M6.4 8h7.2" /></>, props)

export const IconBack = (props: IconProps): ReactElement =>
  strokeIcon(<><path d="M16 10H4" /><path d="m8.4 5.6-4.4 4.4 4.4 4.4" /></>, props)

export const IconServer = (props: IconProps): ReactElement =>
  strokeIcon(<><rect x="3" y="4" width="14" height="5" rx="1.4" /><rect x="3" y="11" width="14" height="5" rx="1.4" /><path d="M6 6.5h.1M6 13.5h.1" /></>, props)

export const IconSend = (props: IconProps): ReactElement =>
  strokeIcon(<><path d="M10 15.5V4.5" /><path d="m5.6 8.9 4.4-4.4 4.4 4.4" /></>, props)

export const IconEdit = (props: IconProps): ReactElement =>
  strokeIcon(<><path d="m4 16 1-4 8-8 3 3-8 8z" /><path d="m11.4 5.6 3 3" /></>, props)

export const IconTrash = (props: IconProps): ReactElement =>
  strokeIcon(<><path d="M4 6h12" /><path d="M6 6l.8 10h6.4L14 6" /><path d="M8 6V4.2h4V6" /></>, props)

export const IconChevronDown = (props: IconProps): ReactElement =>
  strokeIcon(<><path d="m5 7.5 5 5 5-5" /></>, props)

export const IconPanelLeft = (props: IconProps): ReactElement =>
  strokeIcon(<><rect x="3" y="3.5" width="14" height="13" rx="2" /><path d="M7.6 3.8v12.4" /></>, props)

export const IconSliders = (props: IconProps): ReactElement =>
  strokeIcon(<><path d="M4 5.5h12" /><path d="M4 10h12" /><path d="M4 14.5h12" /><circle cx="7.5" cy="5.5" r="1.2" /><circle cx="12.5" cy="10" r="1.2" /><circle cx="8.5" cy="14.5" r="1.2" /></>, props)

export const IconTasks = (props: IconProps): ReactElement =>
  strokeIcon(<><rect x="3.2" y="3.6" width="13.6" height="12.8" rx="2" /><path d="M6.4 7.4h7.2" /><path d="M6.4 10.2h7.2" /><path d="M6.4 13h4.4" /></>, props)

export const IconLibrary = (props: IconProps): ReactElement =>
  strokeIcon(<><path d="M4 4.4h5.2l1.6 1.8L12.4 4.4H16v11.2h-4.8L9.2 17.4l-2-1.8H4z" /><path d="M9.2 6.2v9.4" /></>, props)

export const IconHistory = (props: IconProps): ReactElement =>
  strokeIcon(<><path d="M4.2 10a5.8 5.8 0 1 1 1.7 4.1" /><path d="M4.2 14.4v-4.2h4.2" /><path d="M10 6.6v3.8l2.6 1.6" /></>, props)

export const IconArrowRight = (props: IconProps): ReactElement =>
  strokeIcon(<><path d="M4 10h12" /><path d="m11.6 5.6 4.4 4.4-4.4 4.4" /></>, props)

export const IconCheck = (props: IconProps): ReactElement =>
  strokeIcon(<><path d="m4.2 10.4 3.8 3.8 7.8-8.4" /></>, props)

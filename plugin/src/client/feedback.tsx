import { useEffect, useRef, useState, type ReactElement, type ReactNode } from 'react'

type Kind = 'success' | 'error' | 'info'

export function Feedback({ kind, children, dismiss }: { kind: Kind; children: ReactNode; dismiss?: { label: string; close: () => void } }): ReactElement {
  return (
    <div className="cnw-feedback" data-kind={kind} role={kind === 'error' ? 'alert' : 'status'}>
      <span aria-hidden="true" className="cnw-feedback-icon">{kind === 'success' ? '✓' : kind === 'error' ? '!' : 'i'}</span>
      <div>{children}</div>
      {dismiss && <button type="button" className="cnw-icon-button" aria-label={dismiss.label} onClick={dismiss.close}>×</button>}
    </div>
  )
}

export function Toast({ error, notice, closeLabel }: { error: string; notice: string; closeLabel: string }): ReactElement | null {
  const [visible, setVisible] = useState(true)
  useEffect(() => {
    setVisible(true)
    if (error || !notice) return
    const timer = setTimeout(() => setVisible(false), 4000)
    return () => clearTimeout(timer)
  }, [error, notice])
  if (!visible || !(error || notice)) return null
  return <Feedback kind={error ? 'error' : 'success'} dismiss={{ label: closeLabel, close: () => setVisible(false) }}>{error || notice}</Feedback>
}

/** Use the top layer for focus containment and inert background, with a fully styled surface. */
export function Modal({ title, children, close, busy }: { title: string; children: ReactNode; close: () => void; busy: boolean }): ReactElement {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    return () => dialog.close()
  }, [])
  return (
    <dialog className="cnw-modal" ref={ref} aria-label={title} onCancel={event => {
      event.preventDefault()
      if (!busy) close()
    }} onClick={event => {
      if (event.target === event.currentTarget && !busy) close()
    }}>
      <div className="cnw-modal-content">
        <h2 className="cnw-modal-title">{title}</h2>
        {children}
      </div>
    </dialog>
  )
}

export function ConfirmAction({ label, title, description, cancel, busy, run, children, className }: {
  label: string; title: string; description: string; cancel: string; busy: boolean
  run: () => Promise<unknown>; children: ReactNode; className: string
}): ReactElement {
  const [open, setOpen] = useState(false)
  const close = (): void => setOpen(false)
  return <>
    <button type="button" disabled={busy} className={className} aria-haspopup="dialog" title={title}
      aria-label={`${title} · ${description}`} onClick={() => setOpen(true)}>{children}</button>
    {open && <Modal title={title} busy={busy} close={close}>
      <p className="cnw-modal-description">{description}</p>
      <div className="cnw-modal-actions">
        <button type="button" className="cnw-button" onClick={close} disabled={busy}>{cancel}</button>
        <button type="button" className="cnw-button cnw-destructive" disabled={busy} onClick={() => { close(); void run() }}>{label}</button>
      </div>
    </Modal>}
  </>
}

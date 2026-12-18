import { useId, useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent, ReactElement } from 'react'
import { createPortal } from 'react-dom'
import { IconCheck, IconChevronDown } from './workbench-icons.tsx'

interface DropdownProps {
  label: string
  options: Array<{ value: string; label: string }>
  value: string
  onChange: (value: string) => void
  disabled?: boolean
  icon?: ReactElement
  iconOnly?: boolean
  className?: string
}

export const DROPDOWN_CSS = `
.cnw-dd{display:inline-flex;align-items:center;gap:6px;min-width:0;max-width:100%;box-sizing:border-box;border:0;border-radius:8px;padding:6px 8px;font:inherit;color:inherit;background:transparent;cursor:pointer;text-align:left}
.cnw-dd:enabled:hover,.cnw-dd[aria-expanded=true]{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.09))}
.cnw-dd:disabled{opacity:.48;cursor:default}
.cnw-dd:focus-visible{outline:2px solid #6489e5;outline-offset:2px}
.cnw-dd svg,.cnw-dd-arrow{flex:none}
.cnw-dd-arrow{display:flex;opacity:.48}
.cnw-dd[aria-expanded=true] .cnw-dd-arrow{transform:rotate(180deg)}
.cnw-dd-text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cnw-dd-list{position:fixed;z-index:10000;box-sizing:border-box;width:max-content;overflow:auto;overscroll-behavior:contain;scrollbar-width:thin;padding:5px;border:1px solid var(--dsw-alias-border-l1,#e9eaec);border-radius:13px;box-shadow:0 6px 28px rgb(0 0 0 / 10%),0 1px 4px rgb(0 0 0 / 4%);background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#17181a);font-size:14px;line-height:1.45;user-select:none}
.cnw-dd-option{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:8px 10px;border-radius:8px;cursor:pointer;overflow-wrap:anywhere}
.cnw-dd-option[data-active=true]{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.09))}
.cnw-dd-check{display:flex;flex:none;width:16px;color:#4e79df}
`

// The list lives outside scroll containers; keep it aligned with the trigger even on zoom.
function position(button: HTMLElement, list: HTMLElement): void {
  const viewport = window.visualViewport
  const x = viewport?.offsetLeft ?? 0
  const y = viewport?.offsetTop ?? 0
  const width = viewport?.width ?? document.documentElement.clientWidth
  const height = viewport?.height ?? document.documentElement.clientHeight
  const rect = button.getBoundingClientRect()
  const available = Math.max(0, width - 16)
  list.style.maxWidth = `${Math.min(440, available)}px`
  list.style.minWidth = `${Math.min(available, 440, Math.max(156, rect.width))}px`
  const below = y + height - rect.bottom - 14
  const above = rect.top - y - 14
  const desired = Math.min(320, list.scrollHeight + 2)
  const flip = below < desired && above > below
  list.style.maxHeight = `${Math.max(0, Math.min(320, flip ? above : below))}px`
  const left = rect.left + list.offsetWidth > x + width - 8 ? rect.right - list.offsetWidth : rect.left
  const top = flip ? rect.top - list.offsetHeight - 6 : rect.bottom + 6
  list.style.left = `${Math.max(x + 8, Math.min(left, x + width - list.offsetWidth - 8))}px`
  list.style.top = `${Math.max(y + 8, Math.min(top, y + height - list.offsetHeight - 8))}px`
}

export function Dropdown({ label, options, value, onChange, disabled, icon, iconOnly, className }: DropdownProps): ReactElement {
  const id = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const popup = useRef<HTMLDivElement>(null)
  const [cursor, setCursor] = useState<number | null>(null)
  const selected = options.findIndex(item => item.value === value)
  const text = options[selected]?.label ?? label
  const inactive = disabled || !options.length
  const open = !inactive && cursor !== null
  const active = Math.min(cursor ?? 0, options.length - 1)

  useLayoutEffect(() => {
    if (inactive) setCursor(null)
    const button = trigger.current
    const list = popup.current
    if (!open || !button || !list) return
    const place = (): void => position(button, list)
    const close = (): void => setCursor(null)
    const outside = (event: Event): void => {
      const path = event.composedPath()
      if (!path.includes(button) && !path.includes(list)) close()
    }
    const scroll = (event: Event): void => { if (event.target !== list) place() }
    place()
    const observer = new ResizeObserver(place)
    observer.observe(button)
    observer.observe(list)
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('focusin', outside, true)
    window.addEventListener('blur', close)
    window.addEventListener('scroll', scroll, true)
    window.addEventListener('resize', place)
    window.visualViewport?.addEventListener('resize', place)
    window.visualViewport?.addEventListener('scroll', place)
    return () => {
      observer.disconnect()
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('focusin', outside, true)
      window.removeEventListener('blur', close)
      window.removeEventListener('scroll', scroll, true)
      window.removeEventListener('resize', place)
      window.visualViewport?.removeEventListener('resize', place)
      window.visualViewport?.removeEventListener('scroll', place)
    }
  }, [open, inactive, options.length])

  useLayoutEffect(() => {
    const list = popup.current
    const row = list?.children[active] as HTMLElement | undefined
    if (!list || !row) return
    if (row.offsetTop < list.scrollTop) list.scrollTop = row.offsetTop
    else if (row.offsetTop + row.offsetHeight > list.scrollTop + list.clientHeight) {
      list.scrollTop = row.offsetTop + row.offsetHeight - list.clientHeight
    }
  }, [open, active])

  function choose(index: number): void {
    setCursor(null)
    trigger.current?.focus({ preventScroll: true })
    onChange(options[index].value)
  }

  function keyDown(event: KeyboardEvent<HTMLButtonElement>): void {
    if (event.nativeEvent.isComposing) return
    const last = options.length - 1
    switch (event.key) {
      case 'ArrowDown': setCursor(open ? Math.min(last, active + 1) : Math.max(0, selected)); break
      case 'ArrowUp': setCursor(open ? Math.max(0, active - 1) : selected < 0 ? last : selected); break
      case 'Home': setCursor(0); break
      case 'End': setCursor(last); break
      case 'Enter': case ' ':
        if (!event.repeat) {
          if (open) choose(active)
          else setCursor(Math.max(0, selected))
        }
        break
      case 'Escape':
        if (!open) return
        setCursor(null)
        break
      case 'Tab': setCursor(null); return
      default: return
    }
    event.preventDefault()
    event.stopPropagation()
  }

  // Keep DOM focus on the trigger so Tab follows the original page order, not the portal.
  return <>
    <button ref={trigger} type="button" role="combobox" className={`cnw-dd ${className ?? ''}`}
      disabled={inactive} title={iconOnly ? label : text} aria-label={label} aria-expanded={open}
      aria-controls={open ? id : undefined} aria-activedescendant={open ? `${id}-${active}` : undefined}
      onKeyDown={keyDown} onClick={event => {
        event.currentTarget.focus({ preventScroll: true })
        setCursor(open ? null : Math.max(0, selected))
      }}>
      {icon}
      {!iconOnly && <>
        <span className="cnw-dd-text">{text}</span>
        <span className="cnw-dd-arrow" aria-hidden="true"><IconChevronDown size={14} /></span>
      </>}
    </button>
    {open && createPortal(
      <div ref={popup} id={id} className="cnw-dd-list" role="listbox" aria-label={label}
        onMouseDown={event => event.preventDefault()}>
        {options.map((item, index) => (
          <div key={item.value} id={`${id}-${index}`} className="cnw-dd-option" role="option"
            aria-selected={index === selected} data-active={index === active}
            onPointerMove={event => { if (event.pointerType === 'mouse') setCursor(index) }}
            onClick={() => choose(index)}>
            <span>{item.label}</span>
            <span className="cnw-dd-check" aria-hidden="true">{index === selected && <IconCheck size={16} />}</span>
          </div>
        ))}
      </div>, document.body,
    )}
  </>
}

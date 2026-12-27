import { memo, useEffect, useRef, useState } from 'react'
import { useFloatingMenu } from './floating'

export type SelectOption = { value: string; label: string }

/** Themed dropdown. Native <select> option popups ignore CSS colors in the
 *  desktop WebKit window, so the app uses this instead. */
export const Select = memo(function Select({ value, options, onChange, ariaLabel, disabled = false, id, className = '', title, menuAlign = 'start' }: {
  value: string
  options: SelectOption[]
  onChange: (value: string) => void
  ariaLabel?: string
  disabled?: boolean
  id?: string
  className?: string
  title?: string
  menuAlign?: 'start' | 'end'
}) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const current = options.find(option => option.value === value) ?? options[0]
  useFloatingMenu(open, triggerRef, menuRef, { align: menuAlign, matchAnchor: true })

  useEffect(() => {
    if (!open) return
    const closeOnOutside = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
    }
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('pointerdown', closeOnOutside)
    document.addEventListener('keydown', closeOnEscape)
    return () => {
      document.removeEventListener('pointerdown', closeOnOutside)
      document.removeEventListener('keydown', closeOnEscape)
    }
  }, [open])

  const choose = (next: string) => {
    setOpen(false)
    if (next !== value) onChange(next)
  }

  return (
    <div ref={rootRef} className={`ui-select${className ? ` ${className}` : ''}${open ? ' open' : ''}${disabled ? ' disabled' : ''}`} title={title}>
      <button ref={triggerRef} type="button" id={id} className="ui-select-button" aria-haspopup="listbox" aria-expanded={open} aria-label={ariaLabel} disabled={disabled} onClick={() => setOpen(prev => !prev)}>
        <span className="ui-select-value">{current?.label ?? ''}</span>
        <span className="ui-select-arrow" aria-hidden="true" />
      </button>
      {open && <div ref={menuRef} className="ui-select-menu" role="listbox" aria-label={ariaLabel}>
        {options.map(option => (
          <button type="button" key={option.value} role="option" aria-selected={option.value === value} className={`ui-select-option${option.value === value ? ' selected' : ''}`} onClick={() => choose(option.value)}>
            {option.label}
          </button>
        ))}
      </div>}
    </div>
  )
})

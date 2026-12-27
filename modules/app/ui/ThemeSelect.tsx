import { memo, useEffect, useRef, useState, type CSSProperties } from 'react'
import { useFloatingMenu } from './floating'

export type ThemeSelectOption = { value: string; label: string }

/** Dropdown with a vertical radio group and a sliding pill. */
export const ThemeSelect = memo(function ThemeSelect({ value, options, onChange, ariaLabel, title, className = '', radioName = 'cs2dv-theme-segment' }: {
  value: string
  options: ThemeSelectOption[]
  onChange: (value: string) => void
  ariaLabel?: string
  title?: string
  className?: string
  radioName?: string
}) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const current = options.find(option => option.value === value) ?? options[0]
  const currentIndex = Math.max(0, options.findIndex(option => option.value === value))
  useFloatingMenu(open, triggerRef, menuRef, { align: 'end', gap: 10, matchAnchor: true })

  useEffect(() => {
    if (!open) return
    const closeOnOutside = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
    }
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setOpen(false)
      triggerRef.current?.focus()
    }
    document.addEventListener('pointerdown', closeOnOutside)
    document.addEventListener('keydown', closeOnEscape)
    return () => {
      document.removeEventListener('pointerdown', closeOnOutside)
      document.removeEventListener('keydown', closeOnEscape)
    }
  }, [open])

  const pillStyle = { '--seg-index': currentIndex, '--seg-count': Math.max(1, options.length) } as CSSProperties

  return (
    <div ref={rootRef} className={`ui-select theme-seg-select${className ? ` ${className}` : ''}${open ? ' open' : ''}`} title={title}>
      <button ref={triggerRef} type="button" className="ui-select-button" aria-haspopup="true" aria-expanded={open} aria-label={ariaLabel} onClick={() => setOpen(prev => !prev)}>
        <span className="ui-select-value">{current?.label ?? ''}</span>
        <span className="ui-select-arrow" aria-hidden="true" />
      </button>
      {open && <div ref={menuRef} className="ui-select-menu theme-seg-menu" role="radiogroup" aria-label={ariaLabel} style={pillStyle}>
        <span className="theme-seg-pill" aria-hidden="true" />
        {options.map(option => (
          <label key={option.value} className="theme-seg-option">
            <input type="radio" name={radioName} value={option.value} checked={option.value === value} onChange={() => { if (option.value !== value) onChange(option.value) }} />
            <span>{option.label}</span>
          </label>
        ))}
      </div>}
    </div>
  )
})

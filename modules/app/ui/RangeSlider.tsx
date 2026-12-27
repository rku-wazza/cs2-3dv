import { useCallback, useLayoutEffect, useRef, type CSSProperties, type RefObject } from 'react'

export function rangePercent(value: number, min: number, max: number): number {
  if (!(max > min)) return 0
  return Math.max(0, Math.min(100, ((value - min) / (max - min)) * 100))
}

export function syncRangeVisual(input: HTMLInputElement, formatValue?: (value: number) => string) {
  const wrap = input.closest('.range-slider') as HTMLElement | null
  if (!wrap) return
  const min = Number(input.min || 0)
  const max = Number(input.max || 100)
  const val = Number(input.value || 0)
  wrap.style.setProperty('--v', `${rangePercent(val, min, max)}%`)
  const thumb = wrap.querySelector('.range-slider-thumb') as HTMLElement | null
  if (thumb) {
    thumb.dataset.value = formatValue ? formatValue(val) : String(val)
  }
}

export function RangeSlider({
  id,
  className,
  min,
  max,
  step,
  value,
  ariaLabel,
  title,
  formatValue,
  onChange,
  onDoubleClick,
  inputRef,
}: {
  id?: string
  className?: string
  min: number
  max: number
  step: number | string
  value: number
  ariaLabel?: string
  title?: string
  formatValue?: (value: number) => string
  onChange: (value: number) => void
  onDoubleClick?: () => void
  inputRef?: RefObject<HTMLInputElement | null>
}) {
  const localRef = useRef<HTMLInputElement | null>(null)
  const setRef = useCallback(
    (node: HTMLInputElement | null) => {
      localRef.current = node
      if (inputRef) inputRef.current = node
    },
    [inputRef],
  )

  useLayoutEffect(() => {
    if (localRef.current) syncRangeVisual(localRef.current, formatValue)
  }, [value, min, max, formatValue])

  const pct = rangePercent(value, min, max)
  const display = formatValue ? formatValue(value) : String(value)

  return (
    <div
      className={`range-slider${className ? ` ${className}` : ''}`}
      style={{ '--v': `${pct}%` } as CSSProperties}
    >
      <span className="range-slider-track" aria-hidden="true">
        <span className="range-slider-thumb" data-value={display} />
      </span>
      <input
        ref={setRef}
        id={id}
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        aria-label={ariaLabel}
        title={title}
        onInput={(event) => syncRangeVisual(event.currentTarget, formatValue)}
        onChange={(event) => {
          syncRangeVisual(event.currentTarget, formatValue)
          onChange(Number(event.currentTarget.value))
        }}
        onDoubleClick={onDoubleClick}
      />
    </div>
  )
}

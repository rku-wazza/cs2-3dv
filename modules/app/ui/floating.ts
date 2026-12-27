import { useLayoutEffect, type RefObject } from 'react'

const VIEWPORT_MARGIN = 8

export type MenuAlign = 'start' | 'center' | 'end'

/** Keep a pop-up menu inside the window. It opens below its button when there
 *  is room, otherwise above it, and shifts left/right to stay on screen. */
export function useFloatingMenu(
  open: boolean,
  anchorRef: RefObject<HTMLElement | null>,
  menuRef: RefObject<HTMLElement | null>,
  options: { align?: MenuAlign; gap?: number; matchAnchor?: boolean } = {},
) {
  const align = options.align ?? 'start'
  const gap = options.gap ?? 8
  const matchAnchor = options.matchAnchor ?? false

  useLayoutEffect(() => {
    if (!open) return
    const anchor = anchorRef.current
    const menu = menuRef.current
    if (!anchor || !menu) return

    const place = (resetCap: boolean) => {
      const a = anchor.getBoundingClientRect()
      const vw = window.innerWidth
      const vh = window.innerHeight

      menu.style.position = 'fixed'
      menu.style.right = 'auto'
      menu.style.bottom = 'auto'
      menu.style.transform = 'none'
      menu.style.left = '0px'
      menu.style.top = '0px'
      menu.style.maxWidth = `${Math.max(0, vw - VIEWPORT_MARGIN * 2)}px`
      if (matchAnchor) menu.style.minWidth = `${Math.round(a.width)}px`
      if (resetCap) {
        menu.style.maxHeight = ''
        menu.style.overflowY = ''
      }

      let rect = menu.getBoundingClientRect()
      const viewportHeight = Math.max(0, vh - VIEWPORT_MARGIN * 2)
      if (rect.height > viewportHeight) {
        menu.style.maxHeight = `${viewportHeight}px`
        menu.style.overflowY = 'auto'
        rect = menu.getBoundingClientRect()
      }

      const width = Math.min(rect.width, Math.max(0, vw - VIEWPORT_MARGIN * 2))
      const height = rect.height

      let left = a.left
      if (align === 'end') left = a.right - width
      else if (align === 'center') left = a.left + (a.width - width) / 2
      const maxLeft = Math.max(VIEWPORT_MARGIN, vw - VIEWPORT_MARGIN - width)
      left = Math.min(Math.max(VIEWPORT_MARGIN, left), maxLeft)

      const below = a.bottom + gap
      const above = a.top - gap - height
      const fitsBelow = below + height <= vh - VIEWPORT_MARGIN
      const fitsAbove = above >= VIEWPORT_MARGIN
      let top: number
      if (fitsBelow) top = below
      else if (fitsAbove) top = above
      else {
        const spaceBelow = vh - VIEWPORT_MARGIN - below
        const spaceAbove = a.top - gap - VIEWPORT_MARGIN
        top = spaceBelow >= spaceAbove ? below : above
      }
      const maxTop = Math.max(VIEWPORT_MARGIN, vh - VIEWPORT_MARGIN - height)
      top = Math.min(Math.max(VIEWPORT_MARGIN, top), maxTop)

      menu.style.left = `${Math.round(left)}px`
      menu.style.top = `${Math.round(top)}px`
    }

    place(true)
    const onResize = () => place(true)
    const onScroll = () => place(false)
    window.addEventListener('resize', onResize)
    window.addEventListener('scroll', onScroll, true)
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => place(false)) : null
    observer?.observe(menu)
    return () => {
      window.removeEventListener('resize', onResize)
      window.removeEventListener('scroll', onScroll, true)
      observer?.disconnect()
    }
  }, [open, anchorRef, menuRef, align, gap, matchAnchor])
}

import type { SelectOption } from './ui/Select'

export type ThemeMode = 'light' | 'dark'

export type ThemeOption = {
  id: string
  label: string
  modes: ThemeMode[]
  defaultMode: ThemeMode
  colors: Partial<Record<ThemeMode, string>>
}

export type { SelectOption }

const DOCS = import.meta.glob('../../DESIGN*.md', { query: '?raw', import: 'default', eager: true }) as Record<string, string>

function parseColors(doc: string): Record<string, string> {
  const frontmatter = doc.match(/^---\s*\n([\s\S]*?)\n---/)?.[1] ?? ''
  const colors: Record<string, string> = {}
  let inColors = false
  for (const line of frontmatter.split('\n')) {
    if (/^colors:\s*$/.test(line)) { inColors = true; continue }
    if (inColors && /^\S/.test(line)) break
    if (!inColors) continue
    const match = line.match(/^\s{2}([A-Za-z0-9-]+):\s*["']?(#[0-9a-fA-F]{3,8})["']?\s*$/)
    if (match) colors[match[1]] = match[2]
  }
  return colors
}

function luminance(hex: string): number {
  let value = hex.replace('#', '')
  if (value.length === 3) value = value.split('').map(char => char + char).join('')
  if (value.length >= 6) value = value.slice(0, 6)
  if (value.length !== 6) return 0
  const channel = (offset: number) => {
    const raw = parseInt(value.slice(offset, offset + 2), 16) / 255
    return raw <= 0.04045 ? raw / 12.92 : Math.pow((raw + 0.055) / 1.055, 2.4)
  }
  return 0.2126 * channel(0) + 0.7152 * channel(2) + 0.0722 * channel(4)
}

function formatLabel(name: string): string {
  if (name.toLowerCase() === 'raycast') return 'Raycast'
  if (name.toLowerCase() === 'deepseek') return 'DeepSeek'
  return name
}

const themes: ThemeOption[] = []

for (const [path, raw] of Object.entries(DOCS)) {
  const file = path.split('/').pop() ?? ''
  const name = file.match(/^DESIGN\(([^)]+)\)\.md$/)?.[1]
  if (!name) continue
  const id = name.toLowerCase()
  if (id === 'figma') continue

  const colors = parseColors(raw)
  const surfaces = Object.entries(colors).filter(([key]) => /canvas|surface|background|tile|card/i.test(key))
  const lightSurfaces = surfaces.filter(([, hex]) => luminance(hex) > 0.75)
  const darkSurfaces = surfaces.filter(([, hex]) => luminance(hex) < 0.25)

  const modes: ThemeMode[] = []
  if (lightSurfaces.length) modes.push('light')
  if (darkSurfaces.length) modes.push('dark')

  const canvas = colors.canvas
  let defaultMode: ThemeMode = canvas && luminance(canvas) > 0.5 ? 'light' : 'dark'
  if (modes.length && !modes.includes(defaultMode)) defaultMode = modes[0]
  if (!modes.length) modes.push(defaultMode)

  const lightColor = lightSurfaces.find(([key]) => /canvas/i.test(key))?.[1] ?? lightSurfaces[0]?.[1]
  const darkColor = [...darkSurfaces].sort((a, b) => luminance(a[1]) - luminance(b[1]))[0]?.[1]

  themes.push({
    id,
    label: formatLabel(name),
    modes,
    defaultMode,
    colors: {
      ...(lightColor ? { light: lightColor } : {}),
      ...(darkColor ? { dark: darkColor } : {}),
    },
  })
}

themes.sort((a, b) => {
  if (a.id === 'raycast') return -1
  if (b.id === 'raycast') return 1
  return a.label.localeCompare(b.label)
})

export const THEMES: ThemeOption[] = themes
export const DEFAULT_THEME_ID: string = themes.find(theme => theme.modes.length === 1)?.id ?? themes[0]?.id ?? ''

export function themeColor(theme: ThemeOption, mode: ThemeMode): string {
  return theme.colors[mode] ?? theme.colors[theme.defaultMode] ?? '#07080a'
}

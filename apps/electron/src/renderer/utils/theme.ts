import { ref } from 'vue'
import { DEFAULT_THEME_PALETTE, normalizeThemePalette, type ThemePalette } from '../../shared/theme-palette'

export type { ThemePalette }
export type ThemePreference = 'system' | 'light' | 'dark'
export type ResolvedTheme = 'light' | 'dark'

const MEDIA_QUERY = '(prefers-color-scheme: dark)'
const PALETTE_KEY = 'the-world:theme-palette'
export const appliedThemePalette = ref<ThemePalette>(DEFAULT_THEME_PALETTE)

/** nativeTheme sets the initial color scheme. Mirror the palette for the first
 * frame only, until the main process or the desktop snapshot supplies it. */
export function initializeAppearance (): void {
  applyThemePreference('system')
  let cached: string | null = null
  try {
    cached = window.localStorage.getItem(PALETTE_KEY)
  } catch { /* A restricted renderer can still load settings via IPC. */ }
  applyThemePalette(normalizeThemePalette(cached))
}

export function applyThemePalette (palette: ThemePalette): void {
  const next = normalizeThemePalette(palette)
  appliedThemePalette.value = next
  document.documentElement.dataset.palette = next
  try {
    window.localStorage.setItem(PALETTE_KEY, next)
  } catch { /* The settings store remains authoritative. */ }
}

export function watchThemePalette (): () => void {
  // A broadcast or a user selection can arrive while the initial read is pending.
  let pending = true
  const initial = appliedThemePalette.value
  const unsubscribe = window.electronAPI?.onThemePaletteChanged?.(palette => {
    pending = false
    applyThemePalette(palette)
  })
  void window.electronAPI?.getThemePalette?.().then(palette => {
    if (pending && appliedThemePalette.value === initial) applyThemePalette(palette)
  }).catch(() => { /* Retain the cached palette. */ })
  return () => {
    pending = false
    unsubscribe?.()
  }
}

function getSystemTheme (): ResolvedTheme {
  return window.matchMedia(MEDIA_QUERY).matches ? 'dark' : 'light'
}

export function resolveThemePreference (preference: ThemePreference): ResolvedTheme {
  return preference === 'system' ? getSystemTheme() : preference
}

export function getAppliedThemePreference (): ThemePreference {
  const current = document.documentElement.dataset.themePreference
  if (current === 'light' || current === 'dark' || current === 'system') {
    return current
  }
  return 'system'
}

export function applyThemePreference (preference: ThemePreference): ResolvedTheme {
  const resolved = resolveThemePreference(preference)
  document.documentElement.dataset.themePreference = preference
  document.documentElement.dataset.theme = resolved
  document.documentElement.style.colorScheme = resolved
  return resolved
}

export function watchSystemThemeChange (callback: () => void): () => void {
  const mediaQuery = window.matchMedia(MEDIA_QUERY)
  const handler = () => callback()

  if (typeof mediaQuery.addEventListener === 'function') {
    mediaQuery.addEventListener('change', handler)
    return () => mediaQuery.removeEventListener('change', handler)
  }

  mediaQuery.addListener(handler)
  return () => mediaQuery.removeListener(handler)
}

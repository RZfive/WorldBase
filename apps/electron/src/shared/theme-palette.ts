/** A palette supplies both appearances. The OS appearance preference stays independent. */
export const THEME_PALETTES = ['porcelain', 'classic', 'tea', 'pine'] as const
export type ThemePalette = typeof THEME_PALETTES[number]
export const DEFAULT_THEME_PALETTE: ThemePalette = 'porcelain'

export function normalizeThemePalette (value: unknown): ThemePalette {
  return THEME_PALETTES.find(palette => palette === value) ?? DEFAULT_THEME_PALETTE
}

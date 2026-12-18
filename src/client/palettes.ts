export type FilmPaletteId =
  | 'tokyo-midnight'
  | 'california-haze'
  | 'hong-kong-1962'
  | 'parisian-dawn'
  | 'arrakis-gold'
  | 'seoul-afterglow'
  | 'nordic-winter'
  | 'roman-afternoon'
  | 'ocean-solitude'
  | 'silver-gelatin'

export interface FilmPalette {
  id: FilmPaletteId
  name: string
  en: string
  swatches: readonly [string, string, string, string]
}

export const filmPalettes: readonly FilmPalette[] = [
  { id: 'tokyo-midnight', name: '东京雨夜', en: 'Tokyo Midnight', swatches: ['#F4E6D2', '#E59654', '#1F6E6A', '#0A1114'] },
  { id: 'california-haze', name: '加州暮霭', en: 'California Haze', swatches: ['#FCE3C4', '#E08266', '#6A587B', '#181722'] },
  { id: 'hong-kong-1962', name: '花样年华', en: 'Hong Kong 1962', swatches: ['#F7DFC2', '#B23532', '#265952', '#120A0A'] },
  { id: 'parisian-dawn', name: '巴黎晨雾', en: 'Parisian Dawn', swatches: ['#F8F2EC', '#D6A4A8', '#5E758E', '#171C24'] },
  { id: 'arrakis-gold', name: '沙丘鎏金', en: 'Arrakis Gold', swatches: ['#FAF0DC', '#E2AF6F', '#9E5B34', '#1A130F'] },
  { id: 'seoul-afterglow', name: '首尔余晖', en: 'Seoul Afterglow', swatches: ['#F2EDF6', '#D47B9E', '#3A589C', '#0C1020'] },
  { id: 'nordic-winter', name: '北欧雪林', en: 'Nordic Winter', swatches: ['#EFF4F6', '#9CB8C6', '#335B5E', '#0D171C'] },
  { id: 'roman-afternoon', name: '罗马午后', en: 'Roman Afternoon', swatches: ['#FAF1E1', '#D97B54', '#5E6B47', '#1C1612'] },
  { id: 'ocean-solitude', name: '深海孤光', en: 'Ocean Solitude', swatches: ['#EAF3F5', '#78B0BE', '#244A73', '#07111F'] },
  { id: 'silver-gelatin', name: '银盐胶片', en: 'Silver Gelatin', swatches: ['#F4F3EE', '#BAB8B1', '#545558', '#0D0E10'] },
] as const

export const defaultPaletteId: FilmPaletteId = 'tokyo-midnight'

export function isFilmPaletteId(value: string | null | undefined): value is FilmPaletteId {
  return !!value && filmPalettes.some(item => item.id === value)
}

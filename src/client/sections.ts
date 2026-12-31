export const historySections = {
  timeline: '历史时间线',
  graph: '知识图谱',
  checks: '一致性检查',
  revisions: '创作修订',
} as const

export type HistorySection = keyof typeof historySections

export function isHistorySection(section: string | undefined): section is HistorySection {
  return section !== undefined && Object.hasOwn(historySections, section)
}

export const v03Sections = {
  maps: '历史地图',
  worldlines: '世界线与快照',
  knowledge: '角色认知',
  novels: '小说工坊',
  'story-threads': '创作线',
} as const

export type V03Section = keyof typeof v03Sections

export function isV03Section(section: string | undefined): section is V03Section {
  return section !== undefined && Object.hasOwn(v03Sections, section)
}

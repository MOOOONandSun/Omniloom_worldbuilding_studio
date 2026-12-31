import type { FieldDefinition } from '../shared/projects'

export const kinds = { text: '文本', number: '数值', boolean: '布尔值', reference: '实体引用' } as const
export const cards = { single: '单值', multi: '多值' } as const
export const times = { static: '静态', dynamic: '动态' } as const

export function describe(f: Pick<FieldDefinition, 'valueKind' | 'cardinality' | 'temporalMode'>) {
  return [kinds[f.valueKind], cards[f.cardinality], times[f.temporalMode]].join(' · ')
}

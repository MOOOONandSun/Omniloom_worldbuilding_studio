import { simulationLimits } from '../../shared/simulation'
import type { Program } from '../../shared/simulation'

export type WizardPresetId =
  | 'granary'
  | 'caravan'
  | 'migration'
  | 'tpl-fixed-growth'
  | 'tpl-bounded-stock'
  | 'tpl-variable-yield'

export interface WizardFieldSpec {
  id: string
  label: string
  unit?: string
  min?: number
  max?: number
  integer?: boolean
  defaultValue: number
}

export interface WizardPresetDef {
  id: WizardPresetId
  group: 'scenario' | 'pattern'
  title: string
  tagline: string
  defaultUnit: string
  editableUnit?: boolean
  formulaSummary: string
  fields: WizardFieldSpec[]
}

export const wizardPresets: readonly WizardPresetDef[] = [
  {
    id: 'granary',
    group: 'scenario',
    title: '粮仓消耗',
    tagline: '有限库存 · 耗尽自动停止',
    defaultUnit: '袋',
    formulaSummary: '模板 bounded-stock：每步 stock = max(0, stock − use)；当 stock ≤ 0 时自动停止。',
    fields: [
      { id: 'stock', label: '现有存粮', unit: '袋', min: 1, max: simulationLimits.absNumber, defaultValue: 11 },
      { id: 'use', label: '每步消耗', unit: '袋', min: 1, max: simulationLimits.absNumber, defaultValue: 3 },
      { id: 'steps', label: '最多步数', unit: '步', min: 1, max: simulationLimits.steps, integer: true, defaultValue: 10 },
    ],
  },
  {
    id: 'caravan',
    group: 'scenario',
    title: '商队损耗',
    tagline: '定量变化 · 步数防负校验',
    defaultUnit: '箱',
    formulaSummary: '模板 fixed-growth：每步 value = value + delta（delta = −损耗）。该模板不保底，试玩校验步数避免负库存。',
    fields: [
      { id: 'value', label: '携带货物', unit: '箱', min: 1, max: simulationLimits.absNumber, defaultValue: 40 },
      { id: 'loss', label: '每站损耗', unit: '箱', min: 0, max: simulationLimits.absNumber, defaultValue: 2 },
      { id: 'steps', label: '行进站数', unit: '站', min: 1, max: simulationLimits.steps, integer: true, defaultValue: 5 },
    ],
  },
  {
    id: 'migration',
    group: 'scenario',
    title: '双城迁徙',
    tagline: '顺序规则 · 总人口守恒',
    defaultUnit: '人',
    formulaSummary: '受限顺序规则：moved = min(a, rate) → a = a − moved → b = b + moved（4 个沙盒参数，总数恒定守恒）。',
    fields: [
      { id: 'a', label: '甲城人口', unit: '人', min: 0, max: simulationLimits.absNumber, integer: true, defaultValue: 80 },
      { id: 'b', label: '乙城人口', unit: '人', min: 0, max: simulationLimits.absNumber, integer: true, defaultValue: 20 },
      { id: 'rate', label: '每步最多迁移', unit: '人', min: 0, max: simulationLimits.absNumber, integer: true, defaultValue: 5 },
      { id: 'steps', label: '观察步数', unit: '步', min: 1, max: simulationLimits.steps, integer: true, defaultValue: 3 },
    ],
  },
  {
    id: 'tpl-fixed-growth',
    group: 'pattern',
    title: '每步固定变化',
    tagline: '匹配内置模板 fixed-growth',
    defaultUnit: '点',
    editableUnit: true,
    formulaSummary: '模板 fixed-growth：每步 value = value + delta（可正可负）。',
    fields: [
      { id: 'value', label: '起始数值', min: -simulationLimits.absNumber, max: simulationLimits.absNumber, defaultValue: 100 },
      { id: 'delta', label: '每步增减', min: -simulationLimits.absNumber, max: simulationLimits.absNumber, defaultValue: 12 },
      { id: 'steps', label: '推演步数', unit: '步', min: 1, max: simulationLimits.steps, integer: true, defaultValue: 6 },
    ],
  },
  {
    id: 'tpl-bounded-stock',
    group: 'pattern',
    title: '库存撑多久',
    tagline: '匹配内置模板 bounded-stock',
    defaultUnit: '份',
    editableUnit: true,
    formulaSummary: '模板 bounded-stock：每步 stock = max(0, stock − use)，归零时自动停止。',
    fields: [
      { id: 'stock', label: '初始库存', min: 1, max: simulationLimits.absNumber, defaultValue: 50 },
      { id: 'use', label: '每步消耗', min: 1, max: simulationLimits.absNumber, defaultValue: 8 },
      { id: 'steps', label: '最多观察', unit: '步', min: 1, max: simulationLimits.steps, integer: true, defaultValue: 10 },
    ],
  },
  {
    id: 'tpl-variable-yield',
    group: 'pattern',
    title: '产出有波动',
    tagline: '匹配内置模板 variable-yield',
    defaultUnit: '单位',
    editableUnit: true,
    formulaSummary: '模板 variable-yield：每步在 [low, high] 之间按固定随机种子抽整数产量累加至 total。',
    fields: [
      { id: 'total', label: '已有累计', min: -simulationLimits.absNumber, max: simulationLimits.absNumber, defaultValue: 0 },
      { id: 'low', label: '最低产出', min: -simulationLimits.absNumber, max: simulationLimits.absNumber, integer: true, defaultValue: 4 },
      { id: 'high', label: '最高产出', min: -simulationLimits.absNumber, max: simulationLimits.absNumber, integer: true, defaultValue: 12 },
      { id: 'seed', label: '随机种子', min: 0, max: 0xffffffff, integer: true, defaultValue: 42 },
      { id: 'steps', label: '推演步数', unit: '步', min: 1, max: simulationLimits.steps, integer: true, defaultValue: 8 },
    ],
  },
] as const

export interface WizardDraft {
  presetId: WizardPresetId
  title: string
  unit: string
  values: Record<string, string>
}

export function presetTemplateRequirement(
  presetId: WizardPresetId,
): { key: 'fixed-growth' | 'bounded-stock' | 'variable-yield'; variables: readonly string[] } | null {
  switch (presetId) {
    case 'granary':
    case 'tpl-bounded-stock':
      return { key: 'bounded-stock', variables: ['stock', 'use'] }
    case 'caravan':
    case 'tpl-fixed-growth':
      return { key: 'fixed-growth', variables: ['value', 'delta'] }
    case 'tpl-variable-yield':
      return { key: 'variable-yield', variables: ['total', 'low', 'high'] }
    case 'migration':
      return null
  }
}

export function isWizardPresetAvailable(
  presetId: WizardPresetId,
  templates: readonly { key: string; variables: readonly string[] }[],
): boolean {
  const req = presetTemplateRequirement(presetId)
  if (!req) return true
  const found = templates.find(t => t.key === req.key)
  if (!found) return false
  if (found.variables.length !== req.variables.length) return false
  return req.variables.every(v => found.variables.includes(v))
}

export function createWizardDraft(presetId: WizardPresetId): WizardDraft {
  const def = wizardPresets.find(p => p.id === presetId) ?? wizardPresets[0]!
  const values: Record<string, string> = {}
  for (const field of def.fields) values[field.id] = String(field.defaultValue)
  return {
    presetId: def.id,
    title: `试算：${def.title}`,
    unit: def.defaultUnit,
    values,
  }
}

export const dualCityMigrationProgram: Program = {
  rules: [
    {
      name: '计算本步迁移人数',
      set: {
        key: 'moved',
        value: { op: 'min', left: { variable: 'a' }, right: { variable: 'rate' } },
      },
    },
    {
      name: '甲城迁出',
      set: {
        key: 'a',
        value: { op: 'sub', left: { variable: 'a' }, right: { variable: 'moved' } },
      },
    },
    {
      name: '乙城迁入',
      set: {
        key: 'b',
        value: { op: 'add', left: { variable: 'b' }, right: { variable: 'moved' } },
      },
    },
  ],
}

export interface WizardPayloads {
  experimentPayload: {
    title: string
    note: string
    branchId: string
    startTick: number
    stepTicks: number
    bindings: { kind: 'parameter'; key: string; unit: string; value: number }[]
  }
  runPayload: {
    mode: 'rules'
    steps: number
    seed: number
    manual: []
    events: []
    template?: { kind: 'builtin'; key: 'fixed-growth' | 'bounded-stock' | 'variable-yield' }
    program?: Program
  }
  variablePreview: { key: string; label: string; value: number; unit: string }[]
}

export type WizardBuildResult =
  | { ok: true; payloads: WizardPayloads }
  | { ok: false; error: string }

function readField(def: WizardPresetDef, values: Record<string, string>, id: string): { ok: true; value: number } | { ok: false; error: string } {
  const spec = def.fields.find(f => f.id === id)
  if (!spec) return { ok: false, error: `缺少参数 ${id}` }
  const raw = (values[id] ?? '').trim()
  if (!raw) return { ok: false, error: `请填写「${spec.label}」。` }
  const num = Number(raw)
  if (!Number.isFinite(num)) return { ok: false, error: `「${spec.label}」须为有效数字。` }
  if (spec.integer && !Number.isInteger(num)) return { ok: false, error: `「${spec.label}」须为整数。` }
  if (spec.min !== undefined && num < spec.min) return { ok: false, error: `「${spec.label}」不能小于 ${spec.min}。` }
  if (spec.max !== undefined && num > spec.max) return { ok: false, error: `「${spec.label}」不能大于 ${spec.max}。` }
  return { ok: true, value: num === 0 ? 0 : num }
}

export function buildWizardPayloads(
  draft: WizardDraft,
  opts: { branchId: string; startTick: number; stepTicks: number },
): WizardBuildResult {
  const def = wizardPresets.find(p => p.id === draft.presetId)
  if (!def) return { ok: false, error: '未找到对应的试算情景。' }

  const title = draft.title.trim() || `试算：${def.title}`
  if (title.length > 120) return { ok: false, error: '实验名称不能超过 120 字。' }
  const unit = (def.editableUnit ? draft.unit : def.defaultUnit).trim().slice(0, 24)

  const parsed: Record<string, number> = {}
  for (const spec of def.fields) {
    const res = readField(def, draft.values, spec.id)
    if (!res.ok) return res
    parsed[spec.id] = res.value
  }

  const steps = parsed.steps!
  if (!Number.isSafeInteger(opts.stepTicks) || opts.stepTicks < 1 || opts.stepTicks > simulationLimits.stepTicks) {
    return { ok: false, error: `每步跨越刻度数须为 1 至 ${simulationLimits.stepTicks} 之间的整数。` }
  }
  const endTickBig = BigInt(opts.startTick) + BigInt(opts.stepTicks) * BigInt(steps)
  if (endTickBig > BigInt(Number.MAX_SAFE_INTEGER) || endTickBig < BigInt(Number.MIN_SAFE_INTEGER)) {
    return { ok: false, error: '推演终点超出世界时间安全整数范围，请调小步数或步长。' }
  }

  const baseExp = {
    title,
    note: `通过「一句话试算 · ${def.title}」生成的隔离沙盒实验（纯沙盒参数，不绑定也不写入世界观正史）。`,
    branchId: opts.branchId,
    startTick: opts.startTick,
    stepTicks: opts.stepTicks,
  }

  if (draft.presetId === 'granary' || draft.presetId === 'tpl-bounded-stock') {
    const stock = parsed.stock!
    const use = parsed.use!
    return {
      ok: true,
      payloads: {
        experimentPayload: {
          ...baseExp,
          bindings: [
            { kind: 'parameter', key: 'stock', unit, value: stock },
            { kind: 'parameter', key: 'use', unit, value: use },
          ],
        },
        runPayload: {
          mode: 'rules',
          steps,
          seed: 0,
          manual: [],
          events: [],
          template: { kind: 'builtin', key: 'bounded-stock' },
        },
        variablePreview: [
          { key: 'stock', label: '库存', value: stock, unit },
          { key: 'use', label: '每步消耗', value: use, unit },
        ],
      },
    }
  }

  if (draft.presetId === 'caravan') {
    const value = parsed.value!
    const loss = parsed.loss!
    if (loss > 0) {
      const maxSafeSteps = Math.floor(value / loss)
      if (steps > maxSafeSteps) {
        return {
          ok: false,
          error: `「商队损耗」使用定量变化模板，不自动保底。按当前货物 ${value} ${unit}、每站损耗 ${loss} ${unit} 计算，最多行进 ${maxSafeSteps} 站以避免负库存；如需耗尽自动停止请改选「粮仓消耗」。`,
        }
      }
    }
    const delta = loss === 0 ? 0 : -loss
    return {
      ok: true,
      payloads: {
        experimentPayload: {
          ...baseExp,
          bindings: [
            { kind: 'parameter', key: 'value', unit, value },
            { kind: 'parameter', key: 'delta', unit, value: delta },
          ],
        },
        runPayload: {
          mode: 'rules',
          steps,
          seed: 0,
          manual: [],
          events: [],
          template: { kind: 'builtin', key: 'fixed-growth' },
        },
        variablePreview: [
          { key: 'value', label: '货物量', value, unit },
          { key: 'delta', label: '每站净变化', value: delta, unit },
        ],
      },
    }
  }

  if (draft.presetId === 'migration') {
    const a = parsed.a!
    const b = parsed.b!
    const rate = parsed.rate!
    return {
      ok: true,
      payloads: {
        experimentPayload: {
          ...baseExp,
          bindings: [
            { kind: 'parameter', key: 'a', unit, value: a },
            { kind: 'parameter', key: 'b', unit, value: b },
            { kind: 'parameter', key: 'rate', unit, value: rate },
            { kind: 'parameter', key: 'moved', unit, value: 0 },
          ],
        },
        runPayload: {
          mode: 'rules',
          steps,
          seed: 0,
          manual: [],
          events: [],
          program: dualCityMigrationProgram,
        },
        variablePreview: [
          { key: 'a', label: '甲城人口', value: a, unit },
          { key: 'b', label: '乙城人口', value: b, unit },
          { key: 'rate', label: '单步上限', value: rate, unit },
          { key: 'moved', label: '本步迁移（临时量）', value: 0, unit },
        ],
      },
    }
  }

  if (draft.presetId === 'tpl-fixed-growth') {
    const value = parsed.value!
    const delta = parsed.delta!
    return {
      ok: true,
      payloads: {
        experimentPayload: {
          ...baseExp,
          bindings: [
            { kind: 'parameter', key: 'value', unit, value },
            { kind: 'parameter', key: 'delta', unit, value: delta },
          ],
        },
        runPayload: {
          mode: 'rules',
          steps,
          seed: 0,
          manual: [],
          events: [],
          template: { kind: 'builtin', key: 'fixed-growth' },
        },
        variablePreview: [
          { key: 'value', label: '起始值', value, unit },
          { key: 'delta', label: '每步增减', value: delta, unit },
        ],
      },
    }
  }

  // tpl-variable-yield
  const total = parsed.total!
  const low = parsed.low!
  const high = parsed.high!
  const seed = parsed.seed!
  if (low > high) {
    return { ok: false, error: '「最低产出」不能大于「最高产出」。' }
  }
  const rangeSize = BigInt(high) - BigInt(low) + 1n
  if (rangeSize < 1n || rangeSize > 0x100000000n) {
    return { ok: false, error: '随机产出上下界范围大小须在 1 至 2³² 之间。' }
  }
  return {
    ok: true,
    payloads: {
      experimentPayload: {
        ...baseExp,
        bindings: [
          { kind: 'parameter', key: 'total', unit, value: total },
          { kind: 'parameter', key: 'low', unit, value: low },
          { kind: 'parameter', key: 'high', unit, value: high },
        ],
      },
      runPayload: {
        mode: 'rules',
        steps,
        seed,
        manual: [],
        events: [],
        template: { kind: 'builtin', key: 'variable-yield' },
      },
      variablePreview: [
        { key: 'total', label: '初始累计', value: total, unit },
        { key: 'low', label: '单步下限', value: low, unit },
        { key: 'high', label: '单步上限', value: high, unit },
      ],
    },
  }
}

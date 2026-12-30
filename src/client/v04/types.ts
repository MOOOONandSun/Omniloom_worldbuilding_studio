import type { Condition, ExecutionConfig, Formula, Program, SimulationScalar, Trace } from '../../shared/simulation'

export interface V04Capabilities {
  api: string
  schemaVersion: number
  engineVersion: number
  features: string[]
  limits: {
    variables: number
    rules: number
    steps: number
    edits: number
    changes: number
    events: number
    astDepth: number
    astNodes: number
    absNumber: number
    stepTicks: number
  }
}

export interface PageResult<T> {
  items: T[]
  nextOffset: number | null
}

export function mergePagedItems<T extends { id: string }>(prev: T[], next: T[], append: boolean): T[] {
  if (!append) return next
  const seen = new Set(prev.map(item => item.id))
  const added = next.filter(item => !seen.has(item.id))
  return added.length ? [...prev, ...added] : prev
}

export interface BuiltinTemplate {
  key: string
  title: string
  summary: string
  program: Program
  variables: string[]
  engineVersion: number
}

export interface RuleVersionSummary {
  id: string
  version: number
  createdAt: string
}

export interface RuleVersionDetail {
  id: string
  ruleSetId: string
  version: number
  program: Program
  variables: string[]
  createdAt: string
  ruleSetVersion?: number
}

export interface RuleSetSummary {
  id: string
  name: string
  summary: string
  createdAt: string
  version: number
  latestVersion: number
}

export interface RuleSetCreateResult {
  id: string
  name: string
  summary: string
  createdAt: string
  version: number
  latest: RuleVersionDetail
}

export interface RuleSetPatchResult {
  id: string
  name: string
  summary: string
  createdAt: string
  version: number
}

export interface RuleSetDeleteResult {
  id: string
  deleted: boolean
  counts: { versions: number }
}

export interface RuleSetDetail {
  id: string
  name: string
  summary: string
  createdAt: string
  version: number
  items: RuleVersionSummary[]
  nextOffset: number | null
}

export interface ExperimentBinding {
  id: string
  kind: 'fact' | 'parameter'
  key: string
  unit: string
  value: SimulationScalar
  entityId: string | null
  fieldId: string | null
  baseFactId: string | null
}

export interface ExperimentSummary {
  id: string
  title: string
  note: string
  branchId: string
  basisRevision: number
  startTick: number
  stepTicks: number
  createdAt: string
  version: number
  archivedAt: string | null
}

export interface ExperimentDetail extends ExperimentSummary {
  bindings: ExperimentBinding[]
}

export interface ExperimentDeleteResult {
  id: string
  deleted: boolean
  counts: { runs: number; bindings: number }
}

export interface RunDeleteResult {
  id: string
  deleted: boolean
  experimentVersion: number
}

export type RunState = 'pending' | 'accepted' | 'discarded'

export interface RunOverview {
  id: string
  experimentId: string
  state: RunState
  engineVersion: number
  fingerprint: string
  createdAt: string
  reviewedAt: string | null
  acceptedRevision: number | null
  ruleVersionId: string | null
  builtinKey: string | null
}

export interface RunReceipt {
  revision: number
  factIds: string[]
  preservedPrefixFactIds: string[]
  eventIds: string[]
}

export interface RunDetail extends RunOverview {
  config: ExecutionConfig
  program: Program
  trace: Trace
  receipt: RunReceipt | null
  experimentVersion?: number
}

export interface ReproduceResult {
  runId: string
  engineVersion: number
  storedFingerprint: string
  fingerprint: string
  matches: boolean
}

export type ApprovalBlockerCode =
  | 'RUN_CLOSED'
  | 'PROJECT_ARCHIVED'
  | 'EXPERIMENT_ARCHIVED'
  | 'BRANCH_ARCHIVED'
  | 'BASELINE_CHANGED'
  | 'FIELD_UNAVAILABLE'
  | 'FUTURE_FACT_CONFLICT'
  | 'NO_WRITABLE_OUTPUT'

export interface ApprovalBlocker {
  code: ApprovalBlockerCode
  key?: string
}

export interface ApprovalChange {
  key: string
  tick: number
  before: SimulationScalar
  after: SimulationScalar
  entityId: string | null
  fieldId: string | null
  sandboxOnly: boolean
}

export interface ApprovalEvent {
  title: string
  description: string
  rule?: string
  tick: number
}

export interface ApprovalReview {
  runId: string
  branchId: string
  state: RunState
  latestRevision: number
  token: string | null
  blockers: ApprovalBlocker[]
  changes: ApprovalChange[]
  events: ApprovalEvent[]
}

export interface AcceptResult extends RunReceipt {
  runId: string
  state: 'accepted'
  experimentVersion?: number
}

export const runStateLabels: Record<RunState, string> = {
  pending: '待审批',
  accepted: '已采纳',
  discarded: '已放弃',
}

export const engineModeLabels: Record<ExecutionConfig['mode'], string> = {
  manual: '手动推演',
  rules: '规则推演',
  mixed: '混合推演',
}

export const blockerLabels: Record<ApprovalBlockerCode, string> = {
  RUN_CLOSED: '本次运行已审批或已放弃',
  PROJECT_ARCHIVED: '当前世界观已移入回收站，恢复后才能采纳',
  EXPERIMENT_ARCHIVED: '当前实验已移入回收站，请先恢复实验再重新查看差异',
  BRANCH_ARCHIVED: '实验所属世界线已移入回收站，请先恢复对应世界线再重新查看差异',
  BASELINE_CHANGED: '起点的初始事实已被更正或不再唯一，请基于最新历史新建实验',
  FIELD_UNAVAILABLE: '绑定属性已不可用、组件已解绑或目标资料已删除',
  FUTURE_FACT_CONFLICT: '推演时段与作者已有后续安排重叠或超出原事实边界，已拦截保护原历史',
  NO_WRITABLE_OUTPUT: '本次运行仅有沙盒参数变化且无拟写事件，无需写入世界线',
}

export const comparisonSymbols: Record<Condition['op'], string> = {
  lt: '<',
  lte: '≤',
  eq: '=',
  ne: '≠',
  gte: '≥',
  gt: '>',
}

export const comparisonLabels: Record<Condition['op'], string> = {
  lt: '小于 (<)',
  lte: '小于等于 (≤)',
  eq: '等于 (=)',
  ne: '不等于 (≠)',
  gte: '大于等于 (≥)',
  gt: '大于 (>)',
}

export const binaryOpSymbols: Record<'add' | 'sub' | 'mul' | 'div' | 'mod' | 'min' | 'max' | 'rand', string> = {
  add: '+',
  sub: '−',
  mul: '×',
  div: '÷',
  mod: '%',
  min: 'min',
  max: 'max',
  rand: 'rand',
}

export const binaryOpLabels: Record<'add' | 'sub' | 'mul' | 'div' | 'mod' | 'min' | 'max' | 'rand', string> = {
  add: '相加 (+)',
  sub: '相减 (−)',
  mul: '相乘 (×)',
  div: '相除 (÷)',
  mod: '取余 (%)',
  min: '取较小值 (min)',
  max: '取较大值 (max)',
  rand: '确定性随机整数 (rand)',
}

export const unaryOpLabels: Record<'neg' | 'abs' | 'floor' | 'ceil' | 'round', string> = {
  neg: '取反 (−x)',
  abs: '绝对值 (|x|)',
  floor: '向下取整 (floor)',
  ceil: '向上取整 (ceil)',
  round: '四舍五入 (round)',
}

export function formatScalar(value: SimulationScalar, unit = ''): string {
  const core = typeof value === 'boolean' ? (value ? '是' : '否') : value === '' ? '（空文本）' : String(value)
  return unit ? `${core} ${unit}` : core
}

export function formatFormula(node: Formula | null | undefined, depth = 0): string {
  if (depth > 16 || node === null || node === undefined) return '（无效表达式）'
  if (typeof node === 'number') return Number.isFinite(node) ? String(node) : '（无效数值）'
  if (typeof node !== 'object') return '（无效表达式）'
  if ('variable' in node && typeof node.variable === 'string') return node.variable
  if ('clock' in node && (node.clock === 'step' || node.clock === 'tick')) {
    return node.clock === 'step' ? '当前步数' : '当前刻度'
  }
  if ('value' in node && 'op' in node && typeof node.op === 'string') {
    if (node.op === 'neg') return `−(${formatFormula(node.value, depth + 1)})`
    return `${node.op}(${formatFormula(node.value, depth + 1)})`
  }
  if ('left' in node && 'right' in node && 'op' in node && node.op in binaryOpSymbols) {
    const l = formatFormula(node.left, depth + 1)
    const r = formatFormula(node.right, depth + 1)
    if (node.op === 'min' || node.op === 'max' || node.op === 'rand') {
      return `${node.op}(${l}, ${r})`
    }
    return `(${l} ${binaryOpSymbols[node.op]} ${r})`
  }
  return '（无效表达式）'
}

export function formatCondition(cond: Condition | null | undefined): string {
  if (!cond || typeof cond !== 'object' || !(cond.op in comparisonSymbols)) return '（无效条件）'
  return `${formatFormula(cond.left)} ${comparisonSymbols[cond.op]} ${formatFormula(cond.right)}`
}

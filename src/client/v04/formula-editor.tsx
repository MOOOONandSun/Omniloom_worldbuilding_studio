import { useEffect, useRef, useState } from 'react'
import { comparison, formulaOperator, formulaUnary, simulationLimits, variableKey } from '../../shared/simulation'
import type { Condition, Formula, Program, SimulationRule } from '../../shared/simulation'
import { request, RequestError } from '../api'
import { ConfirmDialog } from '../guide'
import type { ConfirmRequest } from '../guide'
import type { Run } from '../main'
import { RemoteStatus, useRemote } from '../history/common'
import {
  binaryOpLabels, comparisonLabels, formatCondition, formatFormula, mergePagedItems, unaryOpLabels,
} from './types'
import type {
  BuiltinTemplate, PageResult, RuleSetCreateResult, RuleSetDeleteResult, RuleSetDetail, RuleSetPatchResult, RuleSetSummary, RuleVersionDetail, RuleVersionSummary,
} from './types'
import { formatErrorWithCounts } from '../v11/types'
import '../v03/v03.css'
import './v04.css'
import '../v11/v11.css'

type BinaryOp = keyof typeof binaryOpLabels
type UnaryOp = keyof typeof unaryOpLabels
type CmpOp = keyof typeof comparisonLabels

interface AtomSpec {
  kind: 'variable' | 'number' | 'step' | 'tick'
  value: string
}

function atomToFormula(atom: AtomSpec): Formula {
  if (atom.kind === 'step') return { clock: 'step' }
  if (atom.kind === 'tick') return { clock: 'tick' }
  if (atom.kind === 'variable') return { variable: atom.value.trim() || 'value' }
  const num = Number(atom.value)
  return Number.isFinite(num) ? num : 0
}

function formulaToAtom(node: Formula | undefined): AtomSpec {
  if (node === undefined) return { kind: 'number', value: '0' }
  if (typeof node === 'number') return { kind: 'number', value: String(node) }
  if ('variable' in node) return { kind: 'variable', value: node.variable }
  if ('clock' in node) return { kind: node.clock, value: '' }
  return { kind: 'number', value: '0' }
}

function AtomInput({
  label, atom, variables, onChange,
}: {
  label: string
  atom: AtomSpec
  variables: string[]
  onChange: (next: AtomSpec) => void
}) {
  return <div className="sim-row-edit">
    <label>{label}来源
      <select value={atom.kind} onChange={e => {
        const k = e.target.value as AtomSpec['kind']
        onChange({ kind: k, value: k === 'variable' ? (variables[0] ?? 'value') : k === 'number' ? '0' : '' })
      }}>
        <option value="variable">变量</option>
        <option value="number">数字常量</option>
        <option value="step">当前步数</option>
        <option value="tick">当前世界刻度</option>
      </select>
    </label>
    {atom.kind === 'variable' && (variables.length ? (
      <label>{label}变量
        <select value={variables.includes(atom.value) ? atom.value : ''} onChange={e => onChange({ kind: 'variable', value: e.target.value })}>
          {!variables.includes(atom.value) && <option value="">选择变量</option>}
          {variables.map(v => <option key={v} value={v}>{v}</option>)}
        </select>
      </label>
    ) : (
      <label>{label}变量名
        <input maxLength={24} placeholder="例如 value" value={atom.value} onChange={e => onChange({ kind: 'variable', value: e.target.value })} />
      </label>
    ))}
    {atom.kind === 'number' && (
      <label>{label}数值
        <input type="number" step="any" value={atom.value} onChange={e => onChange({ kind: 'number', value: e.target.value })} />
      </label>
    )}
  </div>
}

export function ProgramSummary({ program }: { program: Program }) {
  return <div className="v03-list">
    {program.rules.map((rule, i) => (
      <div key={rule.name + ':' + i} className="sim-formula-code">
        <b>{i + 1}. {rule.name}</b>
        {rule.when && <> · 若 {formatCondition(rule.when)}</>}
        {rule.set && <> → {rule.set.key} = {formatFormula(rule.set.value)}</>}
        {rule.event && <> · 触发事件「{rule.event.title}」</>}
      </div>
    ))}
    {program.stopWhen && (
      <div className="sim-formula-code">
        <b>停止条件：</b>{formatCondition(program.stopWhen)}
      </div>
    )}
  </div>
}

function validateFormulaAst(raw: unknown, budget = { count: 0 }, depth = 0): Formula {
  if (++budget.count > simulationLimits.astNodes || depth > simulationLimits.astDepth) {
    throw Error('公式节点数或嵌套深度超出限制。')
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || Math.abs(raw) > simulationLimits.absNumber) throw Error('公式包含非有限或超限数字。')
    return raw === 0 ? 0 : raw
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('公式节点必须为数字或合法表达式对象。')
  const obj = raw as Record<string, unknown>
  const keys = Object.keys(obj)
  if (keys.length === 1 && Object.hasOwn(obj, 'variable')) {
    const parsed = variableKey.safeParse(obj.variable)
    if (!parsed.success) throw Error('公式中的变量名不合法（须以小写英文字母开头）。')
    return { variable: parsed.data }
  }
  if (keys.length === 1 && Object.hasOwn(obj, 'clock')) {
    if (obj.clock !== 'step' && obj.clock !== 'tick') throw Error('时钟节点仅支持 step 或 tick。')
    return { clock: obj.clock }
  }
  const unary = formulaUnary.safeParse(obj.op)
  if (unary.success && keys.length === 2 && Object.hasOwn(obj, 'value')) {
    return { op: unary.data, value: validateFormulaAst(obj.value, budget, depth + 1) }
  }
  const binary = formulaOperator.safeParse(obj.op)
  if (binary.success && keys.length === 3 && Object.hasOwn(obj, 'left') && Object.hasOwn(obj, 'right')) {
    return {
      op: binary.data,
      left: validateFormulaAst(obj.left, budget, depth + 1),
      right: validateFormulaAst(obj.right, budget, depth + 1),
    }
  }
  throw Error('公式节点结构不合法，请检查 op / left / right / value 字段。')
}

function validateConditionAst(raw: unknown): Condition {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('条件节点必须为对象。')
  const obj = raw as Record<string, unknown>
  const keys = Object.keys(obj)
  const op = comparison.safeParse(obj.op)
  if (!op.success || keys.length !== 3 || !Object.hasOwn(obj, 'left') || !Object.hasOwn(obj, 'right')) {
    throw Error('条件节点必须包含合法的 op、left、right。')
  }
  const budget = { count: 0 }
  return { op: op.data, left: validateFormulaAst(obj.left, budget), right: validateFormulaAst(obj.right, budget) }
}

function validateProgramAst(raw: unknown): Program {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('规则程序必须为 JSON 对象。')
  const obj = raw as Record<string, unknown>
  for (const k of Object.keys(obj)) {
    if (k !== 'rules' && k !== 'stopWhen') throw Error(`包含不支持的顶层字段：${k}`)
  }
  if (!Array.isArray(obj.rules) || obj.rules.length > simulationLimits.rules) {
    throw Error(`rules 必须为数组且最多 ${simulationLimits.rules} 条。`)
  }
  const names = new Set<string>()
  const rules: SimulationRule[] = obj.rules.map((item, idx) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw Error(`第 ${idx + 1} 条规则必须为对象。`)
    const r = item as Record<string, unknown>
    for (const k of Object.keys(r)) {
      if (!['name', 'when', 'set', 'event'].includes(k)) throw Error(`第 ${idx + 1} 条规则包含未知字段：${k}`)
    }
    const name = typeof r.name === 'string' ? r.name.trim() : ''
    if (!name || name.length > 120) throw Error(`第 ${idx + 1} 条规则缺少有效名称。`)
    if (names.has(name)) throw Error(`规则名称重复：${name}`)
    names.add(name)
    const out: SimulationRule = { name }
    if (r.when !== undefined) out.when = validateConditionAst(r.when)
    if (r.set !== undefined) {
      if (!r.set || typeof r.set !== 'object' || Array.isArray(r.set)) throw Error(`规则「${name}」的 set 必须为对象。`)
      const s = r.set as Record<string, unknown>
      if (Object.keys(s).length !== 2 || !Object.hasOwn(s, 'key') || !Object.hasOwn(s, 'value')) {
        throw Error(`规则「${name}」的 set 仅允许 key 与 value。`)
      }
      const key = variableKey.safeParse(s.key)
      if (!key.success) throw Error(`规则「${name}」的写入变量名不合法。`)
      out.set = { key: key.data, value: validateFormulaAst(s.value) }
    }
    if (r.event !== undefined) {
      if (!r.event || typeof r.event !== 'object' || Array.isArray(r.event)) throw Error(`规则「${name}」的 event 必须为对象。`)
      const ev = r.event as Record<string, unknown>
      for (const k of Object.keys(ev)) {
        if (k !== 'title' && k !== 'description') throw Error(`规则「${name}」的 event 包含未知字段：${k}`)
      }
      const title = typeof ev.title === 'string' ? ev.title.trim() : ''
      const description = typeof ev.description === 'string' ? ev.description.trim() : ''
      if (!title || title.length > 120) throw Error(`规则「${name}」的事件标题无效。`)
      if (description.length > 4000) throw Error(`规则「${name}」的事件说明过长。`)
      out.event = { title, description }
    }
    if (!out.set && !out.event) throw Error(`规则「${name}」至少需要配置 set 或 event。`)
    return out
  })
  const stopWhen = obj.stopWhen === undefined ? undefined : validateConditionAst(obj.stopWhen)
  return stopWhen ? { rules, stopWhen } : { rules }
}

export function ProgramBuilder({
  program, variables, onChange, disabled,
}: {
  program: Program
  variables: string[]
  onChange: (next: Program) => void
  disabled?: boolean
}) {
  const [mode, setMode] = useState<'visual' | 'json'>('visual')
  const [jsonText, setJsonText] = useState('')
  const [jsonError, setJsonError] = useState('')

  // Rule draft form
  const [ruleName, setRuleName] = useState('')
  const [hasWhen, setHasWhen] = useState(false)
  const [whenOp, setWhenOp] = useState<CmpOp>('lt')
  const [whenLeft, setWhenLeft] = useState<AtomSpec>({ kind: 'variable', value: variables[0] ?? 'value' })
  const [whenRight, setWhenRight] = useState<AtomSpec>({ kind: 'number', value: '100' })

  const [hasSet, setHasSet] = useState(true)
  const [setKey, setSetKey] = useState(variables[0] ?? 'value')
  const [exprKind, setExprKind] = useState<'binary' | 'unary' | 'atom'>('binary')
  const [binOp, setBinOp] = useState<BinaryOp>('add')
  const [binLeft, setBinLeft] = useState<AtomSpec>({ kind: 'variable', value: variables[0] ?? 'value' })
  const [binRight, setBinRight] = useState<AtomSpec>({ kind: 'variable', value: variables[1] ?? 'delta' })
  const [unOp, setUnOp] = useState<UnaryOp>('round')
  const [unVal, setUnVal] = useState<AtomSpec>({ kind: 'variable', value: variables[0] ?? 'value' })
  const [singleAtom, setSingleAtom] = useState<AtomSpec>({ kind: 'number', value: '0' })

  const [hasEvent, setHasEvent] = useState(false)
  const [eventTitle, setEventTitle] = useState('')
  const [eventDesc, setEventDesc] = useState('')

  // Stop condition form
  const [stopEnabled, setStopEnabled] = useState(!!program.stopWhen)
  const [stopOp, setStopOp] = useState<CmpOp>(program.stopWhen?.op ?? 'lte')
  const [stopLeft, setStopLeft] = useState<AtomSpec>(() => formulaToAtom(program.stopWhen?.left))
  const [stopRight, setStopRight] = useState<AtomSpec>(() => formulaToAtom(program.stopWhen?.right))

  useEffect(() => {
    setStopEnabled(!!program.stopWhen)
    if (program.stopWhen) {
      setStopOp(program.stopWhen.op)
      setStopLeft(formulaToAtom(program.stopWhen.left))
      setStopRight(formulaToAtom(program.stopWhen.right))
    }
  }, [program.stopWhen])

  function switchToJson() {
    setJsonText(JSON.stringify(program, null, 2))
    setJsonError('')
    setMode('json')
  }

  function applyJson() {
    let raw: unknown
    try {
      raw = JSON.parse(jsonText)
    } catch {
      setJsonError('JSON 语法无效，请检查括号与引号。')
      return
    }
    try {
      const validated = validateProgramAst(raw)
      onChange(validated)
      setStopEnabled(!!validated.stopWhen)
      if (validated.stopWhen) {
        setStopOp(validated.stopWhen.op)
        setStopLeft(formulaToAtom(validated.stopWhen.left))
        setStopRight(formulaToAtom(validated.stopWhen.right))
      }
      setJsonError('')
      setMode('visual')
    } catch (err) {
      setJsonError(err instanceof Error ? err.message : '公式结构不符合规范。')
    }
  }

  function addRule() {
    const name = ruleName.trim()
    if (!name || (!hasSet && !hasEvent)) return
    const nextRule: SimulationRule = { name }
    if (hasWhen) {
      nextRule.when = { op: whenOp, left: atomToFormula(whenLeft), right: atomToFormula(whenRight) }
    }
    if (hasSet) {
      const targetKey = setKey.trim()
      if (!targetKey) return
      const value: Formula = exprKind === 'binary'
        ? { op: binOp, left: atomToFormula(binLeft), right: atomToFormula(binRight) }
        : exprKind === 'unary'
          ? { op: unOp, value: atomToFormula(unVal) }
          : atomToFormula(singleAtom)
      nextRule.set = { key: targetKey, value }
    }
    if (hasEvent) {
      const title = eventTitle.trim()
      if (!title) return
      nextRule.event = { title, description: eventDesc.trim() }
    }
    onChange({ ...program, rules: [...program.rules, nextRule] })
    setRuleName('')
    setEventTitle('')
    setEventDesc('')
  }

  function applyStopCondition(enabled: boolean) {
    setStopEnabled(enabled)
    if (!enabled) {
      const { stopWhen: _removed, ...rest } = program
      onChange(rest)
      return
    }
    onChange({
      ...program,
      stopWhen: { op: stopOp, left: atomToFormula(stopLeft), right: atomToFormula(stopRight) },
    })
  }

  return <div className="v03-shell">
    <div className="wrap between">
      <b>规则程序（{program.rules.length} 条规则）</b>
      <div className="v03-tabs" role="group" aria-label="规则编辑方式">
        <button type="button" aria-pressed={mode === 'visual'} onClick={() => setMode('visual')}>可视化构造</button>
        <button type="button" aria-pressed={mode === 'json'} onClick={switchToJson}>结构化 JSON</button>
      </div>
    </div>

    {mode === 'json' ? (
      <div className="v03-card-alt">
        <label>结构化公式 JSON（仅支持受限公式树）
          <textarea
            className="sim-json-area"
            disabled={disabled}
            value={jsonText}
            onChange={e => setJsonText(e.target.value)}
          />
        </label>
        {jsonError && <p role="alert" className="warning">{jsonError}</p>}
        <div className="wrap">
          <button type="button" className="primary" disabled={disabled} onClick={applyJson}>应用 JSON</button>
          <button type="button" onClick={() => setMode('visual')}>返回可视化</button>
        </div>
      </div>
    ) : (
      <fieldset disabled={disabled} style={{ display: 'grid', gap: 12 }}>
        {program.rules.length > 0 ? (
          <ol className="v03-list">
            {program.rules.map((rule, idx) => (
              <li key={rule.name + ':' + idx} className="sim-rule-card">
                <div className="wrap between">
                  <b>{idx + 1}. {rule.name}</b>
                  <div className="wrap">
                    {idx > 0 && <button type="button" className="quiet" onClick={() => {
                      const arr = [...program.rules]
                      const prev = arr[idx - 1]!
                      arr[idx - 1] = arr[idx]!
                      arr[idx] = prev
                      onChange({ ...program, rules: arr })
                    }}>上移</button>}
                    <button type="button" className="quiet" onClick={() => {
                      onChange({ ...program, rules: program.rules.filter((_, i) => i !== idx) })
                    }}>移除</button>
                  </div>
                </div>
                <div className="sim-formula-code">
                  {rule.when ? `若 ${formatCondition(rule.when)}：` : '每步执行：'}
                  {rule.set ? `${rule.set.key} = ${formatFormula(rule.set.value)}` : ''}
                  {rule.set && rule.event ? ' ；' : ''}
                  {rule.event ? `触发事件「${rule.event.title}」` : ''}
                </div>
              </li>
            ))}
          </ol>
        ) : <p>尚未添加规则，可在下方构造第一条规则。</p>}

        <div className="v03-card-alt">
          <h4>添加一条规则</h4>
          <label>规则名称
            <input maxLength={120} placeholder="例如：每步补给、库存耗尽警报" value={ruleName} onChange={e => setRuleName(e.target.value)} />
          </label>

          <label className="wrap">
            <input type="checkbox" checked={hasWhen} onChange={e => setHasWhen(e.target.checked)} />
            仅在满足条件时执行（可选）
          </label>
          {hasWhen && <div className="sim-rule-card">
            <AtomInput label="左侧" atom={whenLeft} variables={variables} onChange={setWhenLeft} />
            <label>比较条件
              <select value={whenOp} onChange={e => setWhenOp(e.target.value as CmpOp)}>
                {(Object.entries(comparisonLabels) as [CmpOp, string][]).map(([k, text]) => (
                  <option key={k} value={k}>{text}</option>
                ))}
              </select>
            </label>
            <AtomInput label="右侧" atom={whenRight} variables={variables} onChange={setWhenRight} />
          </div>}

          <label className="wrap">
            <input type="checkbox" checked={hasSet} onChange={e => setHasSet(e.target.checked)} />
            写入数值变量
          </label>
          {hasSet && <div className="sim-rule-card">
            <div className="pair">
              {variables.length ? (
                <label>目标变量
                  <select value={variables.includes(setKey) ? setKey : ''} onChange={e => setSetKey(e.target.value)}>
                    {!variables.includes(setKey) && <option value="">选择变量</option>}
                    {variables.map(v => <option key={v} value={v}>{v}</option>)}
                  </select>
                </label>
              ) : (
                <label>目标变量名
                  <input maxLength={24} placeholder="例如 value" value={setKey} onChange={e => setSetKey(e.target.value)} />
                </label>
              )}
              <label>计算方式
                <select value={exprKind} onChange={e => setExprKind(e.target.value as typeof exprKind)}>
                  <option value="binary">二元运算（加减乘除/最值/随机）</option>
                  <option value="unary">一元运算（取整/绝对值/取反）</option>
                  <option value="atom">直接取值（常量/变量/时钟）</option>
                </select>
              </label>
            </div>
            {exprKind === 'binary' && <>
              <label>运算符
                <select value={binOp} onChange={e => setBinOp(e.target.value as BinaryOp)}>
                  {(Object.entries(binaryOpLabels) as [BinaryOp, string][]).map(([k, text]) => (
                    <option key={k} value={k}>{text}</option>
                  ))}
                </select>
              </label>
              <AtomInput label="左操作数" atom={binLeft} variables={variables} onChange={setBinLeft} />
              <AtomInput label="右操作数" atom={binRight} variables={variables} onChange={setBinRight} />
            </>}
            {exprKind === 'unary' && <>
              <label>一元运算
                <select value={unOp} onChange={e => setUnOp(e.target.value as UnaryOp)}>
                  {(Object.entries(unaryOpLabels) as [UnaryOp, string][]).map(([k, text]) => (
                    <option key={k} value={k}>{text}</option>
                  ))}
                </select>
              </label>
              <AtomInput label="运算对象" atom={unVal} variables={variables} onChange={setUnVal} />
            </>}
            {exprKind === 'atom' && <AtomInput label="新值" atom={singleAtom} variables={variables} onChange={setSingleAtom} />}
          </div>}

          <label className="wrap">
            <input type="checkbox" checked={hasEvent} onChange={e => setHasEvent(e.target.checked)} />
            同时触发推演事件
          </label>
          {hasEvent && <div className="sim-rule-card">
            <label>事件标题<input maxLength={120} placeholder="例如：仓库补齐" value={eventTitle} onChange={e => setEventTitle(e.target.value)} /></label>
            <label>事件说明<textarea rows={2} maxLength={4000} value={eventDesc} onChange={e => setEventDesc(e.target.value)} /></label>
          </div>}

          <button
            type="button"
            disabled={!ruleName.trim() || (!hasSet && !hasEvent) || (hasSet && !setKey.trim()) || (hasEvent && !eventTitle.trim()) || program.rules.length >= 20}
            onClick={addRule}
          >加入规则列表</button>
        </div>

        <div className="v03-card-alt">
          <label className="wrap">
            <input type="checkbox" checked={stopEnabled} onChange={e => applyStopCondition(e.target.checked)} />
            配置提前停止条件（stopWhen，可选）
          </label>
          {stopEnabled && <>
            <AtomInput label="条件左侧" atom={stopLeft} variables={variables} onChange={setStopLeft} />
            <label>比较符
              <select value={stopOp} onChange={e => setStopOp(e.target.value as CmpOp)}>
                {(Object.entries(comparisonLabels) as [CmpOp, string][]).map(([k, text]) => (
                  <option key={k} value={k}>{text}</option>
                ))}
              </select>
            </label>
            <AtomInput label="条件右侧" atom={stopRight} variables={variables} onChange={setStopRight} />
            <button type="button" onClick={() => applyStopCondition(true)}>更新停止条件</button>
          </>}
        </div>
      </fieldset>
    )}
  </div>
}

export function RuleSetsManager({
  root, pro, readOnly, templates, onRuleSetsChanged, run,
}: {
  root: string
  pro: boolean
  readOnly: boolean
  templates: BuiltinTemplate[]
  onRuleSetsChanged: () => void
  run: Run
}) {
  const [refreshKey, setRefreshKey] = useState(0)
  const [selectedSetId, setSelectedSetId] = useState('')
  const [selectedVerId, setSelectedVerId] = useState('')
  const [creating, setCreating] = useState(false)
  const [newName, setNewName] = useState('')
  const [newSummary, setNewSummary] = useState('')
  const [newProgram, setNewProgram] = useState<Program>({ rules: [] })
  const [editingNewVersion, setEditingNewVersion] = useState<Program>()
  const [editingMeta, setEditingMeta] = useState<{ id: string; version: number; name: string; summary: string }>()
  const [metaError, setMetaError] = useState('')
  const [confirmReq, setConfirmReq] = useState<ConfirmRequest>()

  // Paginated rule sets (V0.4 nextOffset protocol)
  const [ruleSets, setRuleSets] = useState<RuleSetSummary[]>([])
  const [setsNextOffset, setSetsNextOffset] = useState<number | null>(null)
  const [setsLoaded, setSetsLoaded] = useState(false)
  const [setsLoadingMore, setSetsLoadingMore] = useState(false)
  const [setsError, setSetsError] = useState('')
  const setsReqRef = useRef(0)

  async function fetchRuleSetsPage(offset: number, append: boolean) {
    const reqId = ++setsReqRef.current
    if (append) setSetsLoadingMore(true)
    else setSetsError('')
    try {
      const page = await request<PageResult<RuleSetSummary>>(`${root}/v04/rule-sets?limit=100&offset=${offset}`)
      if (reqId !== setsReqRef.current) return
      setRuleSets(prev => mergePagedItems(prev, page.items, append))
      setSetsNextOffset(page.nextOffset)
      setSetsLoaded(true)
    } catch (err) {
      if (reqId !== setsReqRef.current) return
      setSetsError(err instanceof Error ? err.message : '读取规则集列表失败')
      setSetsLoaded(true)
    } finally {
      if (reqId === setsReqRef.current) setSetsLoadingMore(false)
    }
  }

  useEffect(() => {
    setSetsLoaded(false)
    setSetsNextOffset(null)
    void fetchRuleSetsPage(0, false)
  }, [root, refreshKey])

  const effectiveSetId = ruleSets.some(s => s.id === selectedSetId) ? selectedSetId : (ruleSets[0]?.id ?? '')

  // Paginated versions for selected rule set (V0.4 nextOffset protocol)
  const [setDetailMeta, setSetDetailMeta] = useState<{ id: string; name: string; summary: string; version: number }>()
  const [verItems, setVerItems] = useState<RuleVersionSummary[]>([])
  const [verNextOffset, setVerNextOffset] = useState<number | null>(null)
  const [verLoaded, setVerLoaded] = useState(false)
  const [verLoadingMore, setVerLoadingMore] = useState(false)
  const [verError, setVerError] = useState('')
  const verReqRef = useRef(0)

  async function fetchVersionsPage(setId: string, offset: number, append: boolean) {
    const reqId = ++verReqRef.current
    if (append) setVerLoadingMore(true)
    else setVerError('')
    try {
      const page = await request<RuleSetDetail>(`${root}/v04/rule-sets/${setId}?limit=50&offset=${offset}`)
      if (reqId !== verReqRef.current) return
      setSetDetailMeta({ id: page.id, name: page.name, summary: page.summary, version: page.version })
      setVerItems(prev => mergePagedItems(prev, page.items, append))
      setVerNextOffset(page.nextOffset)
      setVerLoaded(true)
    } catch (err) {
      if (reqId !== verReqRef.current) return
      setVerError(err instanceof Error ? err.message : '读取规则版本失败')
      setVerLoaded(true)
    } finally {
      if (reqId === verReqRef.current) setVerLoadingMore(false)
    }
  }

  useEffect(() => {
    verReqRef.current += 1
    setSetDetailMeta(undefined)
    setEditingMeta(undefined)
    setMetaError('')
    setVerItems([])
    setVerNextOffset(null)
    setVerLoaded(false)
    setVerError('')
    if (!effectiveSetId) return
    void fetchVersionsPage(effectiveSetId, 0, false)
  }, [root, effectiveSetId, refreshKey])

  const effectiveVerId = verItems.some(v => v.id === selectedVerId)
    ? selectedVerId
    : (verItems[0]?.id ?? '')
  const verRemote = useRemote<RuleVersionDetail>(
    effectiveVerId ? `${root}/v04/rule-versions/${effectiveVerId}` : '',
    refreshKey,
  )

  function createRuleSet() {
    if (readOnly || !newName.trim() || !newProgram.rules.length) return
    run(async () => {
      const created = await request<RuleSetCreateResult>(`${root}/v04/rule-sets`, 'POST', {
        name: newName.trim(),
        summary: newSummary.trim(),
        program: newProgram,
      })
      setNewName('')
      setNewSummary('')
      setNewProgram({ rules: [] })
      setCreating(false)
      setSelectedSetId(created.id)
      setSelectedVerId(created.latest.id)
      setRefreshKey(k => k + 1)
      onRuleSetsChanged()
    }, '规则集已保存（v1）')
  }

  function publishNextVersion() {
    if (readOnly || !setDetailMeta || !editingNewVersion || !editingNewVersion.rules.length) return
    const targetSetId = setDetailMeta.id
    const latestNum = verItems[0]?.version ?? 1
    run(async () => {
      const created = await request<RuleVersionDetail>(`${root}/v04/rule-sets/${targetSetId}/versions`, 'POST', {
        expectedVersion: latestNum,
        program: editingNewVersion,
      })
      setEditingNewVersion(undefined)
      setSelectedVerId(created.id)
      setRuleSets(prev => prev.map(s => s.id === targetSetId
        ? { ...s, latestVersion: created.version, version: created.ruleSetVersion ?? s.version }
        : s))
      if (created.ruleSetVersion !== undefined) {
        setSetDetailMeta(prev => prev && prev.id === targetSetId ? { ...prev, version: created.ruleSetVersion! } : prev)
        setEditingMeta(prev => prev && prev.id === targetSetId ? { ...prev, version: created.ruleSetVersion! } : prev)
      }
      await fetchVersionsPage(targetSetId, 0, false)
      onRuleSetsChanged()
    }, `已发布新版本 v${latestNum + 1}`)
  }

  function saveRuleSetMeta() {
    if (readOnly || !editingMeta || !editingMeta.name.trim()) return
    setMetaError('')
    run(async () => {
      try {
        const updated = await request<RuleSetPatchResult>(`${root}/v04/rule-sets/${editingMeta.id}`, 'PATCH', {
          name: editingMeta.name.trim(),
          summary: editingMeta.summary.trim(),
          expectedVersion: editingMeta.version,
        })
        setEditingMeta(undefined)
        setSetDetailMeta(prev => prev && prev.id === updated.id
          ? { ...prev, name: updated.name, summary: updated.summary, version: updated.version }
          : prev)
        setRuleSets(prev => prev.map(s => s.id === updated.id
          ? { ...s, name: updated.name, summary: updated.summary, version: updated.version }
          : s))
        onRuleSetsChanged()
      } catch (err) {
        if (err instanceof RequestError && err.code === 'SIM_RULE_SET_CHANGED') {
          try {
            const latest = await request<RuleSetDetail>(`${root}/v04/rule-sets/${editingMeta.id}?limit=1&offset=0`)
            setEditingMeta(prev => prev && prev.id === latest.id ? { ...prev, version: latest.version } : prev)
            setSetDetailMeta(prev => prev && prev.id === latest.id
              ? { ...prev, name: latest.name, summary: latest.summary, version: latest.version }
              : prev)
            setRuleSets(prev => prev.map(s => s.id === latest.id
              ? { ...s, name: latest.name, summary: latest.summary, version: latest.version }
              : s))
            setMetaError(`该规则集已在其他页面更新（最新名称「${latest.name}」）。已保留当前输入并同步最新版本号，核对后可再次点击「保存修改」覆盖保存。`)
          } catch {
            setMetaError('该规则集已在其他页面更新，请刷新列表后重新核对。')
          }
          await fetchVersionsPage(editingMeta.id, 0, false)
          throw new RequestError('REVIEW_ENTRY', '规则集版本已变更')
        }
        throw err
      }
    }, '规则集名称与说明已保存')
  }

  function confirmDeleteRuleSet(meta: { id: string; name: string; version: number }) {
    if (readOnly) return
    setConfirmReq({
      title: '彻底删除规则集',
      message: `永久删除规则集「${meta.name}」及其全部版本？仅当所有版本均未被任何推演运行（含已放弃运行）引用时才可删除，不可撤销。`,
      confirmLabel: '确认删除规则集',
      cancelLabel: '取消',
      onConfirm: () => run(async () => {
        setMetaError('')
        try {
          const q = new URLSearchParams({ expectedVersion: String(meta.version) })
          await request<RuleSetDeleteResult>(`${root}/v04/rule-sets/${meta.id}?${q}`, 'DELETE')
          setEditingMeta(undefined)
          setEditingNewVersion(undefined)
          setSelectedSetId('')
          setSelectedVerId('')
          setRefreshKey(k => k + 1)
          onRuleSetsChanged()
        } catch (err) {
          if (err instanceof RequestError && err.code === 'SIM_RULE_SET_CHANGED') {
            await fetchVersionsPage(meta.id, 0, false)
            setMetaError('规则集已在其他页面更新，原删除确认已失效，请重新核对后再决定是否删除。')
            throw new RequestError('REVIEW_ENTRY', '规则集版本已变更')
          }
          setMetaError(formatErrorWithCounts(err, pro, '删除规则集失败，请核对引用状态。'))
          throw new RequestError('REVIEW_ENTRY', '删除规则集受阻')
        }
      }, '规则集及其全部版本已彻底删除'),
    })
  }

  return <div className="v03-shell">
    <section className="v03-card" aria-label="内置推演模板">
      <h2>内置数值模板（{templates.length}）</h2>
      <div className="v03-two-col">
        {templates.map(tpl => (
          <article key={tpl.key} className="v03-card-alt">
            <div className="wrap between">
              <b>{tpl.title}</b>
              <span className="v03-pill accent">需要变量：{tpl.variables.join(', ')}</span>
            </div>
            <small>{tpl.summary}</small>
            <ProgramSummary program={tpl.program} />
            {pro && !readOnly && <button type="button" className="quiet" onClick={() => {
              setCreating(true)
              setNewName(tpl.title + '（自定义）')
              setNewSummary(tpl.summary)
              setNewProgram(structuredClone(tpl.program))
            }}>以此模板新建规则集</button>}
          </article>
        ))}
      </div>
    </section>

    <section className="v03-card" aria-label="自定义规则集">
      <div className="wrap between">
        <h2>可复用规则集（{ruleSets.length}）</h2>
        {pro && !readOnly && (
          <button type="button" className="primary" onClick={() => setCreating(v => !v)}>
            {creating ? '收起新建' : '＋ 新建规则集'}
          </button>
        )}
      </div>
      {!pro && <p>切换到「专业模式」可创建或追加版本化规则集；基础模式可直接选用已保存规则集运行推演。</p>}

      {creating && pro && !readOnly && <div className="v03-card-alt">
        <h3>新建规则集</h3>
        <div className="pair">
          <label>规则集名称<input maxLength={120} placeholder="例如：港口补给规则" value={newName} onChange={e => setNewName(e.target.value)} /></label>
          <label>说明<input maxLength={4000} value={newSummary} onChange={e => setNewSummary(e.target.value)} /></label>
        </div>
        <ProgramBuilder program={newProgram} variables={[]} onChange={setNewProgram} />
        <div className="wrap">
          <button type="button" className="primary" disabled={!newName.trim() || !newProgram.rules.length} onClick={createRuleSet}>保存为 v1</button>
          <button type="button" onClick={() => setCreating(false)}>取消</button>
        </div>
      </div>}

      <RemoteStatus error={setsError} ready={setsLoaded} retry={() => void fetchRuleSetsPage(0, false)} />
      {setsLoaded && (ruleSets.length ? (
        <div className="sim-split">
          <div className="v03-shell" style={{ gap: 10 }}>
            <ul className="v03-list">
              {ruleSets.map(s => (
                <li key={s.id} className={'v03-item' + (effectiveSetId === s.id ? ' selected' : '')}>
                  <button type="button" className="quiet" style={{ textAlign: 'left', padding: 0 }} onClick={() => {
                    setSelectedSetId(s.id)
                    setSelectedVerId('')
                    setEditingNewVersion(undefined)
                  }}>
                    <b>{s.name}</b>
                  </button>
                  <div className="wrap">
                    <span className="v03-pill accent">最新 v{s.latestVersion}</span>
                  </div>
                  {s.summary && <small>{s.summary}</small>}
                </li>
              ))}
            </ul>
            {setsNextOffset !== null && (
              <button
                type="button"
                disabled={setsLoadingMore}
                onClick={() => void fetchRuleSetsPage(setsNextOffset, true)}
              >{setsLoadingMore ? '正在加载…' : '加载更多规则集'}</button>
            )}
          </div>

          <div className="v03-card-alt">
            <RemoteStatus error={verError} ready={verLoaded} retry={() => effectiveSetId && void fetchVersionsPage(effectiveSetId, 0, false)} />
            {setDetailMeta && <>
              <div className="wrap between">
                <div>
                  <h3 style={{ margin: 0 }}>{setDetailMeta.name}</h3>
                  {setDetailMeta.summary && <small>{setDetailMeta.summary}</small>}
                </div>
                {pro && !readOnly && (
                  <div className="wrap">
                    {verRemote.value && !editingNewVersion && (
                      <button type="button" onClick={() => setEditingNewVersion(structuredClone(verRemote.value!.program))}>
                        基于此版追加新版本
                      </button>
                    )}
                    <button type="button" className="quiet" onClick={() => {
                      setMetaError('')
                      setEditingMeta({
                        id: setDetailMeta.id,
                        version: setDetailMeta.version,
                        name: setDetailMeta.name,
                        summary: setDetailMeta.summary,
                      })
                    }}>编辑名称/说明</button>
                    <button type="button" className="v11-danger-btn" onClick={() => confirmDeleteRuleSet(setDetailMeta)}>
                      删除规则集
                    </button>
                  </div>
                )}
              </div>

              {metaError && <p role="alert" className="warning">{metaError}</p>}

              {editingMeta && editingMeta.id === setDetailMeta.id && pro && !readOnly && (
                <div className="v03-card" aria-label="编辑规则集信息">
                  <h4>编辑规则集名称与说明</h4>
                  <div className="pair">
                    <label>规则集名称
                      <input maxLength={120} value={editingMeta.name} onChange={e => setEditingMeta({ ...editingMeta, name: e.target.value })} />
                    </label>
                    <label>说明
                      <input maxLength={4000} value={editingMeta.summary} onChange={e => setEditingMeta({ ...editingMeta, summary: e.target.value })} />
                    </label>
                  </div>
                  <div className="wrap">
                    <button type="button" className="primary" disabled={!editingMeta.name.trim()} onClick={saveRuleSetMeta}>保存修改</button>
                    <button type="button" onClick={() => setEditingMeta(undefined)}>取消</button>
                  </div>
                </div>
              )}

              <div className="wrap">
                {verItems.map(v => (
                  <button
                    key={v.id}
                    type="button"
                    aria-pressed={effectiveVerId === v.id}
                    onClick={() => setSelectedVerId(v.id)}
                  >v{v.version}</button>
                ))}
                {verNextOffset !== null && (
                  <button
                    type="button"
                    className="quiet"
                    disabled={verLoadingMore}
                    onClick={() => effectiveSetId && void fetchVersionsPage(effectiveSetId, verNextOffset, true)}
                  >{verLoadingMore ? '加载中…' : '加载更多版本'}</button>
                )}
              </div>

              {verRemote.value && <>
                <small>变量清单：{verRemote.value.variables.join(', ') || '无数值变量'} · 创建于 {new Date(verRemote.value.createdAt).toLocaleString('zh-CN')}</small>
                <ProgramSummary program={verRemote.value.program} />
              </>}

              {editingNewVersion && pro && !readOnly && <div className="v03-card">
                <h4>追加新版本（旧版本保留不变）</h4>
                <ProgramBuilder program={editingNewVersion} variables={verRemote.value?.variables ?? []} onChange={setEditingNewVersion} />
                <div className="wrap">
                  <button type="button" className="primary" disabled={!editingNewVersion.rules.length} onClick={publishNextVersion}>发布新版本</button>
                  <button type="button" onClick={() => setEditingNewVersion(undefined)}>取消</button>
                </div>
              </div>}
            </>}
          </div>
        </div>
      ) : <p>尚未保存自定义规则集。</p>)}
    </section>
    <ConfirmDialog request={confirmReq} onClose={() => setConfirmReq(undefined)} />
  </div>
}

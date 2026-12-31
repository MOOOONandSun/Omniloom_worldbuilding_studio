import { useMemo, useState } from 'react'
import type { WorldCalendar } from '../../shared/projects'
import { request } from '../api'
import { playCue } from '../feedback'
import { buildWizardPayloads, createWizardDraft, wizardPresets } from './wizard'
import type { WizardDraft, WizardPresetId } from './wizard'
import type { ExperimentDetail, RunDetail } from './types'

export function SimulationQuickWizard({
  root,
  branchId,
  branchName,
  calendar,
  defaultStartTick = 0,
  defaultStepTicks = 1,
  readOnly,
  restoredElsewhere = false,
  initialPreset = 'granary',
  compact = false,
  onClose,
  onCompleted,
}: {
  root: string
  branchId: string
  branchName: string
  calendar: WorldCalendar
  defaultStartTick?: number
  defaultStepTicks?: number
  readOnly: boolean
  restoredElsewhere?: boolean
  initialPreset?: WizardPresetId
  compact?: boolean
  onClose?: () => void
  onCompleted: (experimentId: string, runId: string) => void
}) {
  const [draft, setDraft] = useState<WizardDraft>(() => createWizardDraft(initialPreset))
  const [stepTicksInput, setStepTicksInput] = useState(() => String(Math.max(1, defaultStepTicks)))
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState('')
  // If POST E succeeded but POST E/runs failed, keep the experiment so retry never duplicates experiments
  const [pendingExp, setPendingExp] = useState<{
    id: string
    signature: string
    title: string
  } | null>(null)

  const presetDef = wizardPresets.find(p => p.id === draft.presetId) ?? wizardPresets[0]!
  const scenarios = wizardPresets.filter(p => p.group === 'scenario')
  const patterns = wizardPresets.filter(p => p.group === 'pattern')

  const rawStepTicks = stepTicksInput.trim()
  const parsedStepTicks = rawStepTicks ? Number(rawStepTicks) : Number.NaN
  const buildResult = useMemo(
    () => buildWizardPayloads(draft, {
      branchId,
      startTick: defaultStartTick,
      stepTicks: Number.isFinite(parsedStepTicks) ? parsedStepTicks : 0,
    }),
    [draft, branchId, defaultStartTick, parsedStepTicks],
  )

  const expSignature = buildResult.ok
    ? JSON.stringify(buildResult.payloads.experimentPayload)
    : ''
  const canReusePendingExp = !!pendingExp && pendingExp.signature === expSignature

  function selectPreset(id: WizardPresetId) {
    setDraft(createWizardDraft(id))
    setSubmitError('')
  }

  function setValue(key: string, val: string) {
    setDraft(prev => ({ ...prev, values: { ...prev.values, [key]: val } }))
    setSubmitError('')
  }

  async function handleRun() {
    if (readOnly || restoredElsewhere || submitting || !buildResult.ok) return
    setSubmitting(true)
    setSubmitError('')
    let expId = canReusePendingExp ? pendingExp!.id : ''
    let expTitle = canReusePendingExp ? pendingExp!.title : buildResult.payloads.experimentPayload.title
    try {
      if (!expId) {
        const createdExp = await request<ExperimentDetail>(
          `${root}/v04/experiments`,
          'POST',
          buildResult.payloads.experimentPayload,
        )
        expId = createdExp.id
        expTitle = createdExp.title
        setPendingExp({ id: createdExp.id, signature: expSignature, title: createdExp.title })
      }
      const createdRun = await request<RunDetail>(
        `${root}/v04/experiments/${expId}/runs`,
        'POST',
        buildResult.payloads.runPayload,
      )
      setPendingExp(null)
      playCue('finish', createdRun.id)
      onCompleted(expId, createdRun.id)
    } catch (err) {
      const msg = err instanceof Error ? err.message : '运行未能完成，请重试。'
      setSubmitError(expId
        ? `已创建沙盒实验「${expTitle}」，但本次运行失败：${msg}。可直接点击「重试运行」复用该实验，不会重复新建。`
        : `创建试算实验失败：${msg}`)
    } finally {
      setSubmitting(false)
    }
  }

  const inlineNum = (fieldId: string, ariaLabel: string, widthCh = 7) => (
    <input
      type="number"
      step="any"
      aria-label={ariaLabel}
      className="sim-wiz-inline-input"
      style={{ width: `${widthCh}ch` }}
      value={draft.values[fieldId] ?? ''}
      onChange={e => setValue(fieldId, e.target.value)}
      disabled={submitting || readOnly}
    />
  )

  const inlineUnit = presetDef.editableUnit ? (
    <input
      type="text"
      maxLength={24}
      aria-label="数值单位"
      className="sim-wiz-inline-input sim-wiz-unit-input"
      value={draft.unit}
      onChange={e => { setDraft(prev => ({ ...prev, unit: e.target.value })); setSubmitError('') }}
      disabled={submitting || readOnly}
    />
  ) : (
    <span className="sim-wiz-unit">{presetDef.defaultUnit}</span>
  )

  function renderSentence() {
    switch (draft.presetId) {
      case 'granary':
        return <p className="sim-wiz-sentence">
          还有 {inlineNum('stock', '现有存粮')} {inlineUnit}，每步吃掉 {inlineNum('use', '每步消耗')} {inlineUnit}，最多看 {inlineNum('steps', '最多步数', 5)} 步。
        </p>
      case 'caravan':
        return <p className="sim-wiz-sentence">
          带 {inlineNum('value', '携带货物')} {inlineUnit}货，每站损耗 {inlineNum('loss', '每站损耗')} {inlineUnit}，行进 {inlineNum('steps', '行进站数', 5)} 站。
        </p>
      case 'migration':
        return <p className="sim-wiz-sentence">
          甲城 {inlineNum('a', '甲城人口')} {inlineUnit}，乙城 {inlineNum('b', '乙城人口')} {inlineUnit}，每步最多迁 {inlineNum('rate', '每步最多迁移')} {inlineUnit}，看 {inlineNum('steps', '观察步数', 5)} 步。
        </p>
      case 'tpl-fixed-growth':
        return <p className="sim-wiz-sentence">
          初始 {inlineNum('value', '起始数值', 8)} {inlineUnit}，每步固定变化 {inlineNum('delta', '每步增减', 7)} {inlineUnit}，连续看 {inlineNum('steps', '推演步数', 5)} 步。
        </p>
      case 'tpl-bounded-stock':
        return <p className="sim-wiz-sentence">
          初始库存 {inlineNum('stock', '初始库存', 8)} {inlineUnit}，每步消耗 {inlineNum('use', '每步消耗', 7)} {inlineUnit}，最多看 {inlineNum('steps', '最多观察', 5)} 步（耗尽即停）。
        </p>
      case 'tpl-variable-yield':
        return <p className="sim-wiz-sentence">
          已有累计 {inlineNum('total', '已有累计', 7)} {inlineUnit}，每步产出 {inlineNum('low', '最低产出', 6)} 到 {inlineNum('high', '最高产出', 6)} {inlineUnit}（随机种子 {inlineNum('seed', '随机种子', 8)}），看 {inlineNum('steps', '推演步数', 5)} 步。
        </p>
    }
  }

  return <section className={'v03-card-alt sim-wiz-shell' + (compact ? ' compact' : '')} aria-label="一句话推演向导">
    <div className="wrap between">
      <div>
        <h3 style={{ margin: 0 }}>30 秒试一试 · 一句话快速推演</h3>
        <small>选择预设只填写本地参数，零写入；点击运行后仅创建隔离沙盒参数实验，不会绑定或改动世界观正史。</small>
      </div>
      {onClose && <button type="button" className="quiet" onClick={onClose}>收起向导</button>}
    </div>

    <div className="sim-wiz-groups">
      <div>
        <span className="sim-wiz-group-label">现成情景</span>
        <div className="sim-wiz-pills" role="group" aria-label="30 秒试一试情景">
          {scenarios.map(p => (
            <button
              key={p.id}
              type="button"
              className="sim-wiz-preset"
              aria-pressed={draft.presetId === p.id}
              onClick={() => selectPreset(p.id)}
            >
              <b>{p.title}</b>
              <span>{p.tagline}</span>
            </button>
          ))}
        </div>
      </div>

      <div>
        <span className="sim-wiz-group-label">按规律选模板</span>
        <div className="sim-wiz-pills" role="group" aria-label="按变化规律选模板">
          {patterns.map(p => (
            <button
              key={p.id}
              type="button"
              className="sim-wiz-preset"
              aria-pressed={draft.presetId === p.id}
              onClick={() => selectPreset(p.id)}
            >
              <b>{p.title}</b>
              <span>{p.tagline}</span>
            </button>
          ))}
        </div>
      </div>
    </div>

    <div className="sim-wiz-sentence-box">
      {renderSentence()}
      <div className="pair sim-wiz-meta-row">
        <label>沙盒实验名称
          <input
            maxLength={120}
            value={draft.title}
            onChange={e => { setDraft(prev => ({ ...prev, title: e.target.value })); setSubmitError('') }}
            disabled={submitting || readOnly}
          />
        </label>
        <label>每步跨越刻度（世界线：{branchName} · 顶级单位：{calendar.levels[0]?.name ?? '刻'}）
          <input
            type="number"
            min={1}
            step={1}
            value={stepTicksInput}
            onChange={e => { setStepTicksInput(e.target.value); setSubmitError('') }}
            disabled={submitting || readOnly}
          />
        </label>
      </div>
    </div>

    {!buildResult.ok && <p role="alert" className="warning">{buildResult.error}</p>}
    {submitError && <p role="alert" className="warning">{submitError}</p>}

    <details className="sim-wiz-algo">
      <summary>查看算法、变量与单位</summary>
      <p style={{ margin: '6px 0' }}>{presetDef.formulaSummary}</p>
      {buildResult.ok && (
        <ul className="sim-wiz-var-list">
          {buildResult.payloads.variablePreview.map(v => (
            <li key={v.key}>
              <span className="sim-binding-key">{v.key}</span>
              <span>{v.label}</span>
              <b>{v.value}{v.unit ? ` ${v.unit}` : ''}</b>
              <small>仅沙盒参数</small>
            </li>
          ))}
        </ul>
      )}
      <small>提示：纯沙盒参数实验不绑定世界观正史事实，运行结果仅供试算与回放，不能直接采纳写入正史；若要推演并写回世界观，请使用「新建推演实验」关联单值动态属性。</small>
    </details>

    <div className="wrap between">
      <div className="wrap">
        <button
          type="button"
          className="primary"
          disabled={readOnly || restoredElsewhere || submitting || !buildResult.ok}
          onClick={() => void handleRun()}
        >
          {submitting
            ? '正在沙盒中推演…'
            : canReusePendingExp
              ? '重试运行（复用已建实验）'
              : '保存沙盒并运行'}
        </button>
        {onClose && <button type="button" onClick={onClose} disabled={submitting}>取消</button>}
      </div>
      <span className="v03-pill gold">纯沙盒隔离 · 零正史写入</span>
    </div>
  </section>
}

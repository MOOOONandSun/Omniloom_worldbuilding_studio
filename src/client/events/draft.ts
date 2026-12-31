import type { EventDetail, EventInput } from '../../shared/events'
import type { WorldCalendar } from '../../shared/projects'
import { defaultPrecision } from '../time/date-input'

type BaseFields = Omit<EventInput, 'startTick' | 'endTick' | 'startPrecision' | 'endPrecision'>

export type EventFormState = BaseFields & {
  startTick: number | null
  startPrecision: number
  startError?: string
  endTick: number | null
  endPrecision: number
  endError?: string
  interval: boolean
}

export interface EventDraft {
  id: string
  base?: EventDetail
  form: EventFormState
  stale?: boolean
}

export interface EventsNavigation {
  open: (id: string, force?: boolean) => void
}

export function makeBlankEventForm(calendar: WorldCalendar): EventFormState {
  const p = defaultPrecision(calendar)
  return {
    title: '', description: '', locationId: null, source: '', canonStatus: 'draft',
    participantIds: [], startTick: 0, startPrecision: p, endTick: null, endPrecision: p, interval: false,
  }
}

export function savedEventDraft(base: EventDetail): EventDraft {
  const {
    id, version: _version, archivedAt: _archivedAt,
    startTick, endTick, startPrecision, endPrecision, ...fields
  } = base
  const sp = startPrecision ?? 0
  const ep = endTick === null ? sp : (endPrecision ?? sp)
  return {
    id, base,
    form: {
      ...fields,
      startTick,
      startPrecision: sp,
      endTick,
      endPrecision: ep,
      interval: endTick !== null,
    },
  }
}

export function eventDirty(draft?: EventDraft, calendar?: WorldCalendar) {
  if (!draft) return false
  const compareKeys: (keyof EventFormState)[] = [
    'title', 'description', 'locationId', 'source', 'canonStatus', 'participantIds',
    'startTick', 'startPrecision', 'endTick', 'endPrecision', 'interval',
  ]
  if (draft.base) {
    const base = savedEventDraft(draft.base).form
    return compareKeys.some(field => JSON.stringify(draft.form[field]) !== JSON.stringify(base[field]))
  }
  const maxP = calendar ? Math.max(0, calendar.levels.length - 1) : 5
  const defP = calendar ? defaultPrecision(calendar) : draft.form.startPrecision
  const blank: EventFormState = {
    title: '', description: '', locationId: null, source: '', canonStatus: 'draft',
    participantIds: [], startTick: 0, startPrecision: defP,
    endTick: null, endPrecision: defP, interval: false,
  }
  return compareKeys.some(field => {
    if (field === 'startPrecision' || field === 'endPrecision') {
      return Math.min(draft.form[field], maxP) !== Math.min(blank[field], maxP)
    }
    return JSON.stringify(draft.form[field]) !== JSON.stringify(blank[field])
  })
}

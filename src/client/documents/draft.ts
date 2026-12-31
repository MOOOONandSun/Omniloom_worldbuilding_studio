import type { DocumentDetail, DocumentInput } from '../../shared/documents'

export interface DocumentDraft {
  base?: DocumentDetail
  newId?: string
  input: DocumentInput
  tag: string
  changed?: boolean
}

export interface DocumentsNavigation {
  open: (id: string, force?: boolean) => void
}

export const blankDocumentInput: DocumentInput = { title: '', body: '', tags: [], entityIds: [] }

export function documentDraftFromSaved(base: DocumentDetail): DocumentDraft {
  const { title, body, tags, entityIds } = base
  return { base, input: { title, body, tags, entityIds }, tag: '' }
}

export function documentDirty(draft?: DocumentDraft) {
  return !!draft && (draft.changed || !!draft.tag ||
    JSON.stringify(draft.input) !== JSON.stringify(draft.base ? documentDraftFromSaved(draft.base).input : blankDocumentInput))
}

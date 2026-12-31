import type { GraphEdge } from '../../shared/history'
import type { RelationType } from '../../shared/time'

export type SliceStatus = 'added' | 'ended' | 'unchanged'

export interface SlicedEdge {
  edge: GraphEdge
  sliceStatus: SliceStatus
}

export interface GraphSliceDiff {
  links: SlicedEdge[]
  inactiveNodes: Set<string>
  addedCount: number
  endedCount: number
  unchangedCount: number
  stableIds: string[]
}

export function canonicalEdgeKey(edge: Pick<GraphEdge, 'sourceId' | 'targetId' | 'typeId'>, symmetric: boolean): string {
  if (symmetric) {
    const [a, b] = edge.sourceId <= edge.targetId ? [edge.sourceId, edge.targetId] : [edge.targetId, edge.sourceId]
    return `${edge.typeId}::${a}::${b}`
  }
  return `${edge.typeId}::${edge.sourceId}->${edge.targetId}`
}

/**
 * Compares two time-slice relation sets on the same worldline.
 * Pending edges are never misclassified as certain transitions; entities that had relations
 * at the baseline tick but none at the current tick are marked inactive WITHOUT guessing
 * birth, death, or departure when no lifecycle evidence exists.
 */
export function diffGraphSlices(
  prevEdges: readonly GraphEdge[],
  currEdges: readonly GraphEdge[],
  typesById: ReadonlyMap<string, RelationType>,
): GraphSliceDiff {
  const prevCertainKeys = new Set<string>()
  const prevNodeSet = new Set<string>()
  const currCertainKeys = new Set<string>()
  const currActiveNodes = new Set<string>()

  const isSym = (edge: GraphEdge) => Boolean(typesById.get(edge.typeId)?.symmetric)

  for (const edge of prevEdges) {
    if (edge.pending) continue
    prevCertainKeys.add(canonicalEdgeKey(edge, isSym(edge)))
    prevNodeSet.add(edge.sourceId)
    prevNodeSet.add(edge.targetId)
  }

  for (const edge of currEdges) {
    if (edge.pending) continue
    currCertainKeys.add(canonicalEdgeKey(edge, isSym(edge)))
    currActiveNodes.add(edge.sourceId)
    currActiveNodes.add(edge.targetId)
  }

  const links: SlicedEdge[] = []
  let addedCount = 0
  let endedCount = 0
  let unchangedCount = 0

  for (const edge of currEdges) {
    if (edge.pending) {
      links.push({ edge, sliceStatus: 'unchanged' })
      continue
    }
    const key = canonicalEdgeKey(edge, isSym(edge))
    if (prevCertainKeys.has(key)) {
      unchangedCount++
      links.push({ edge, sliceStatus: 'unchanged' })
    } else {
      addedCount++
      links.push({ edge, sliceStatus: 'added' })
    }
  }

  for (const edge of prevEdges) {
    if (edge.pending) continue
    const key = canonicalEdgeKey(edge, isSym(edge))
    if (!currCertainKeys.has(key)) {
      endedCount++
      links.push({ edge, sliceStatus: 'ended' })
    }
  }

  const inactiveNodes = new Set<string>()
  for (const id of prevNodeSet) {
    if (!currActiveNodes.has(id)) inactiveNodes.add(id)
  }

  const stableIds = [...new Set([
    ...prevEdges.flatMap(e => [e.sourceId, e.targetId]),
    ...currEdges.flatMap(e => [e.sourceId, e.targetId]),
  ])].sort()

  return {
    links,
    inactiveNodes,
    addedCount,
    endedCount,
    unchangedCount,
    stableIds,
  }
}

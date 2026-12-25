import { z } from 'zod'
import type { DatabaseSync } from 'node:sqlite'
import { mapAssetBytes } from '../v03/maps.js'
import { verifySimulationData } from '../v04/integrity.js'

export function verifyNewProjectData(db: DatabaseSync, schemaVersion: number, reject: (message: string) => never) {
  const invalidReversal = db.prepare(`SELECT 1 FROM event_effect_reversals r JOIN event_effect_batches b
    ON b.world_id=r.world_id AND b.id=r.batch_id WHERE r.revision<=b.revision LIMIT 1`).get()
  if (invalidReversal) reject('事件撤回的修订必须晚于应用修订')
  const kinds = {fact:'facts',relation:'relations',cause:'event_causality',batch:'event_effect_batches'} as const
  for (const [kind, table] of Object.entries(kinds)) {
    if (db.prepare(`SELECT 1 FROM diagnostic_origins o WHERE o.kind=? AND NOT EXISTS
      (SELECT 1 FROM ${table} t WHERE t.id=o.record_id AND t.world_id=o.world_id) LIMIT 1`).get(kind)) {
      reject('检查例外的来源编号无效')
    }
  }

  if (schemaVersion >= 10) {
    const archived = db.prepare(`SELECT 1 FROM worldline_forks f
      JOIN branches p ON p.world_id=f.world_id AND p.id=f.parent_id
      JOIN branches b ON b.world_id=f.world_id AND b.id=f.branch_id
      WHERE p.archived_at IS NOT NULL AND b.archived_at IS NULL LIMIT 1`).get()
    if (archived) reject('已删除的世界线仍有在用子分支')
    for (const table of ['branches', 'historical_snapshots']) {
      const stamp = table === 'branches' ? ',archived_at' : ''
      for (const row of db.prepare('SELECT version' + stamp + ' FROM ' + table).iterate()) {
        if (!Number.isSafeInteger(row.version) || (row.archived_at != null && !z.iso.datetime().safeParse(row.archived_at).success)) {
          reject('无效的记录版本或删除时间')
        }
      }
    }
  }

  if (schemaVersion < 7) return
  if (db.prepare(`SELECT 1 FROM worldline_forks f JOIN branches b ON b.world_id=f.world_id AND b.id=f.branch_id
      LEFT JOIN worldline_forks p ON p.world_id=f.world_id AND p.branch_id=f.parent_id
    WHERE b.is_main=1 OR coalesce(p.created_revision,0)>coalesce(f.basis_revision,0)
    UNION ALL
    SELECT 1 FROM historical_snapshots s JOIN worldline_forks f ON f.world_id=s.world_id AND f.branch_id=s.branch_id
    WHERE coalesce(s.revision,0)<f.created_revision LIMIT 1`).get()) reject('世界线继承或快照引用了不可能的修订')
  if (db.prepare(`SELECT 1 FROM knowledge_records k
    LEFT JOIN events e ON e.world_id=k.world_id AND e.id=k.source_event_id
    LEFT JOIN facts f ON f.world_id=k.world_id AND f.id=k.basis_fact_id
    WHERE (e.branch_id IS NOT NULL AND e.branch_id<>k.branch_id) OR (f.branch_id IS NOT NULL AND f.branch_id<>k.branch_id)
    UNION ALL
    SELECT 1 FROM novel_scenes s JOIN events e ON e.world_id=s.world_id AND e.id=s.event_id WHERE e.branch_id<>s.branch_id
    UNION ALL
    SELECT 1 FROM story_thread_nodes n JOIN events e ON e.world_id=n.world_id AND e.id=n.event_id WHERE e.branch_id<>n.branch_id
    UNION ALL
    SELECT 1 FROM story_thread_nodes n JOIN novel_scenes s ON s.world_id=n.world_id AND s.id=n.scene_id
      JOIN story_threads t ON t.world_id=n.world_id AND t.id=n.thread_id
    WHERE (s.branch_id IS NOT NULL AND s.branch_id IS NOT n.branch_id) OR (t.novel_id IS NOT NULL AND t.novel_id<>s.novel_id)
    LIMIT 1`).get()) reject('关联的认知、场景、事件或创作线不在同一世界线或作品')
  const parents=new Map(db.prepare('SELECT id,received_from_id FROM knowledge_records').all()
    .map(row=>[String(row.id),row.received_from_id===null?null:String(row.received_from_id)]))
  const visited=new Set<string>()
  for(const id of parents.keys()) {
    const current=new Set<string>()
    for(let cursor:string|null=id;cursor&&!visited.has(cursor);cursor=parents.get(cursor)??null) {
      if(current.has(cursor)) reject('认知传播的来源不能形成循环')
      current.add(cursor)
    }
    for(const item of current) visited.add(item)
  }
  for(const row of db.prepare('SELECT image_mime,image_base64 FROM map_layers WHERE image_mime IS NOT NULL').iterate()) {
    try { mapAssetBytes(String(row.image_mime) as 'image/png'|'image/jpeg'|'image/webp', String(row.image_base64)) }
    catch { reject('地图内含无效的本地图像') }
  }
  if (schemaVersion >= 8) verifySimulationData(db,reject)
}

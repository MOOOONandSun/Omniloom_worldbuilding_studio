CREATE TABLE worlds (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  summary TEXT NOT NULL DEFAULT '',
  time_unit TEXT NOT NULL CHECK (length(trim(time_unit)) > 0),
  archived_at TEXT,
  main_branch_id TEXT NOT NULL,
  main_branch_flag INTEGER GENERATED ALWAYS AS (1) STORED,
  FOREIGN KEY (id, main_branch_id, main_branch_flag) REFERENCES branches(world_id, id, is_main)
    DEFERRABLE INITIALLY DEFERRED
) STRICT;

CREATE TABLE branches (
  id TEXT PRIMARY KEY NOT NULL,
  world_id TEXT NOT NULL REFERENCES worlds(id),
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  is_main INTEGER NOT NULL CHECK (is_main IN (0, 1)),
  UNIQUE (world_id, id, is_main),
  UNIQUE (world_id, id)
) STRICT;

CREATE UNIQUE INDEX branches_one_main ON branches(world_id) WHERE is_main = 1;

CREATE TRIGGER worlds_keep_coordinates BEFORE UPDATE OF id, main_branch_id, time_unit ON worlds
WHEN OLD.id IS NOT NEW.id OR OLD.main_branch_id IS NOT NEW.main_branch_id
  OR OLD.time_unit IS NOT NEW.time_unit
BEGIN
  SELECT RAISE(ABORT, '不能修改项目 ID、主分支或时间单位');
END;

CREATE TRIGGER worlds_keep_coordinates_on_replace BEFORE INSERT ON worlds
WHEN EXISTS (
  SELECT 1 FROM worlds WHERE id = NEW.id
    AND (main_branch_id IS NOT NEW.main_branch_id OR time_unit IS NOT NEW.time_unit)
)
BEGIN
  SELECT RAISE(ABORT, '不能替换项目主分支或时间单位');
END;

CREATE TABLE entity_types (
  id TEXT PRIMARY KEY NOT NULL,
  world_id TEXT NOT NULL REFERENCES worlds(id),
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  UNIQUE (world_id, name),
  UNIQUE (world_id, id)
) STRICT;

CREATE TABLE components (
  id TEXT PRIMARY KEY NOT NULL,
  world_id TEXT NOT NULL REFERENCES worlds(id),
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  UNIQUE (world_id, name),
  UNIQUE (world_id, id)
) STRICT;

CREATE TABLE entities (
  id TEXT PRIMARY KEY NOT NULL,
  world_id TEXT NOT NULL REFERENCES worlds(id),
  type_id TEXT NOT NULL,
  label TEXT NOT NULL CHECK (length(trim(label)) > 0),
  archived_at TEXT,
  FOREIGN KEY (world_id, type_id) REFERENCES entity_types(world_id, id),
  UNIQUE (world_id, id)
) STRICT;

CREATE TABLE entity_components (
  world_id TEXT NOT NULL REFERENCES worlds(id),
  entity_id TEXT NOT NULL,
  component_id TEXT NOT NULL,
  FOREIGN KEY (world_id, entity_id) REFERENCES entities(world_id, id),
  FOREIGN KEY (world_id, component_id) REFERENCES components(world_id, id),
  PRIMARY KEY (world_id, entity_id, component_id)
) STRICT;

CREATE TABLE field_definitions (
  id TEXT PRIMARY KEY NOT NULL,
  world_id TEXT NOT NULL REFERENCES worlds(id),
  type_id TEXT,
  component_id TEXT,
  key TEXT NOT NULL CHECK (length(trim(key)) > 0),
  value_kind TEXT NOT NULL CHECK (value_kind IN ('text', 'number', 'boolean', 'reference')),
  cardinality TEXT NOT NULL CHECK (cardinality IN ('single', 'multi')),
  temporal_mode TEXT NOT NULL CHECK (temporal_mode IN ('static', 'dynamic')),
  FOREIGN KEY (world_id, type_id) REFERENCES entity_types(world_id, id),
  FOREIGN KEY (world_id, component_id) REFERENCES components(world_id, id),
  CHECK ((type_id IS NULL) <> (component_id IS NULL)),
  UNIQUE (world_id, type_id, key),
  UNIQUE (world_id, component_id, key),
  UNIQUE (world_id, id)
) STRICT;

CREATE TABLE revisions (
  world_id TEXT NOT NULL REFERENCES worlds(id),
  seq INTEGER NOT NULL CHECK (seq BETWEEN 1 AND 9007199254740991),
  recorded_at TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (length(trim(reason)) > 0),
  PRIMARY KEY (world_id, seq)
) STRICT;

CREATE TABLE facts (
  id TEXT PRIMARY KEY NOT NULL,
  world_id TEXT NOT NULL REFERENCES worlds(id),
  entity_id TEXT NOT NULL,
  field_id TEXT NOT NULL,
  value_state TEXT NOT NULL CHECK (value_state IN ('known', 'unknown', 'null')),
  text_value TEXT,
  number_value REAL CHECK (number_value BETWEEN -1.7976931348623157e308 AND 1.7976931348623157e308),
  bool_value INTEGER CHECK (bool_value IN (0, 1)),
  ref_entity_id TEXT,
  branch_id TEXT NOT NULL,
  from_kind TEXT NOT NULL CHECK (from_kind IN ('known', 'unbounded', 'unknown')),
  from_tick INTEGER,
  to_kind TEXT NOT NULL CHECK (to_kind IN ('known', 'unbounded', 'unknown')),
  to_tick INTEGER,
  canon_status TEXT NOT NULL CHECK (canon_status IN ('draft', 'canon', 'noncanon', 'abandoned')),
  source TEXT NOT NULL CHECK (length(trim(source)) > 0),
  created_rev INTEGER NOT NULL,
  retired_rev INTEGER,
  FOREIGN KEY (world_id, entity_id) REFERENCES entities(world_id, id),
  FOREIGN KEY (world_id, field_id) REFERENCES field_definitions(world_id, id),
  FOREIGN KEY (world_id, ref_entity_id) REFERENCES entities(world_id, id),
  FOREIGN KEY (world_id, branch_id) REFERENCES branches(world_id, id),
  FOREIGN KEY (world_id, created_rev) REFERENCES revisions(world_id, seq),
  FOREIGN KEY (world_id, retired_rev) REFERENCES revisions(world_id, seq),
  CHECK ((from_kind = 'known') = (from_tick IS NOT NULL)),
  CHECK ((to_kind = 'known') = (to_tick IS NOT NULL)),
  CHECK (from_tick BETWEEN -9007199254740991 AND 9007199254740991),
  CHECK (to_tick BETWEEN -9007199254740991 AND 9007199254740991),
  CHECK (from_tick < to_tick),
  CHECK (retired_rev > created_rev),
  CHECK ((text_value IS NOT NULL) + (number_value IS NOT NULL) +
    (bool_value IS NOT NULL) + (ref_entity_id IS NOT NULL) = (value_state = 'known')),
  UNIQUE (world_id, id)
) STRICT;

CREATE TABLE relation_types (
  id TEXT PRIMARY KEY NOT NULL,
  world_id TEXT NOT NULL REFERENCES worlds(id),
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  inverse_label TEXT,
  is_symmetric INTEGER NOT NULL CHECK (is_symmetric IN (0, 1)),
  UNIQUE (world_id, name),
  UNIQUE (world_id, id)
) STRICT;

CREATE TABLE relations (
  id TEXT PRIMARY KEY NOT NULL,
  world_id TEXT NOT NULL REFERENCES worlds(id),
  type_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  from_kind TEXT NOT NULL CHECK (from_kind IN ('known', 'unbounded', 'unknown')),
  from_tick INTEGER,
  to_kind TEXT NOT NULL CHECK (to_kind IN ('known', 'unbounded', 'unknown')),
  to_tick INTEGER,
  canon_status TEXT NOT NULL CHECK (canon_status IN ('draft', 'canon', 'noncanon', 'abandoned')),
  source TEXT NOT NULL CHECK (length(trim(source)) > 0),
  created_rev INTEGER NOT NULL,
  retired_rev INTEGER,
  FOREIGN KEY (world_id, type_id) REFERENCES relation_types(world_id, id),
  FOREIGN KEY (world_id, source_id) REFERENCES entities(world_id, id),
  FOREIGN KEY (world_id, target_id) REFERENCES entities(world_id, id),
  FOREIGN KEY (world_id, branch_id) REFERENCES branches(world_id, id),
  FOREIGN KEY (world_id, created_rev) REFERENCES revisions(world_id, seq),
  FOREIGN KEY (world_id, retired_rev) REFERENCES revisions(world_id, seq),
  CHECK ((from_kind = 'known') = (from_tick IS NOT NULL)),
  CHECK ((to_kind = 'known') = (to_tick IS NOT NULL)),
  CHECK (from_tick BETWEEN -9007199254740991 AND 9007199254740991),
  CHECK (to_tick BETWEEN -9007199254740991 AND 9007199254740991),
  CHECK (from_tick < to_tick),
  CHECK (retired_rev > created_rev),
  UNIQUE (world_id, id)
) STRICT;

CREATE INDEX facts_by_subject ON facts(world_id, branch_id, entity_id, field_id, from_tick);
CREATE INDEX relations_by_source ON relations(world_id, branch_id, source_id, type_id, from_tick);
CREATE INDEX relations_by_target ON relations(world_id, branch_id, target_id, type_id, from_tick);
CREATE UNIQUE INDEX relations_unique_current ON relations(
  world_id, branch_id, type_id, source_id, target_id, canon_status,
  from_kind, coalesce(from_tick, 'absent'), to_kind, coalesce(to_tick, 'absent')
) WHERE retired_rev IS NULL;

CREATE TRIGGER facts_validate_field BEFORE INSERT ON facts
WHEN NOT EXISTS (
  SELECT 1 FROM field_definitions AS f
  JOIN entities AS e ON e.world_id = f.world_id AND e.id = NEW.entity_id
  WHERE f.world_id = NEW.world_id AND f.id = NEW.field_id
    AND (f.type_id = e.type_id OR EXISTS (
      SELECT 1 FROM entity_components AS binding
      WHERE binding.world_id = e.world_id AND binding.entity_id = e.id
        AND binding.component_id = f.component_id
    ))
    AND (NEW.value_state <> 'known' OR CASE f.value_kind
      WHEN 'text' THEN NEW.text_value IS NOT NULL
      WHEN 'number' THEN NEW.number_value IS NOT NULL
      WHEN 'boolean' THEN NEW.bool_value IS NOT NULL
      WHEN 'reference' THEN NEW.ref_entity_id IS NOT NULL
    END)
)
BEGIN
  SELECT RAISE(ABORT, '字段不适用于该实体，或事实值类型错误');
END;

CREATE TRIGGER field_definitions_keep_history BEFORE UPDATE ON field_definitions
WHEN (OLD.type_id IS NOT NEW.type_id OR OLD.component_id IS NOT NEW.component_id
  OR OLD.key IS NOT NEW.key OR OLD.value_kind IS NOT NEW.value_kind
  OR OLD.cardinality IS NOT NEW.cardinality OR OLD.temporal_mode IS NOT NEW.temporal_mode)
  AND EXISTS (SELECT 1 FROM facts WHERE world_id = OLD.world_id AND field_id = OLD.id)
BEGIN
  SELECT RAISE(ABORT, '已有事实引用，不能修改字段语义');
END;

CREATE TRIGGER field_definitions_prevent_history_delete BEFORE DELETE ON field_definitions
WHEN EXISTS (SELECT 1 FROM facts WHERE world_id = OLD.world_id AND field_id = OLD.id)
BEGIN
  SELECT RAISE(ABORT, '已有事实引用，不能删除或替换字段');
END;

CREATE TRIGGER relation_types_keep_history BEFORE UPDATE OF is_symmetric ON relation_types
WHEN OLD.is_symmetric IS NOT NEW.is_symmetric
  AND EXISTS (SELECT 1 FROM relations WHERE world_id = OLD.world_id AND type_id = OLD.id)
BEGIN
  SELECT RAISE(ABORT, '已有关系引用，不能修改关系对称性');
END;

CREATE TRIGGER relation_types_prevent_history_delete BEFORE DELETE ON relation_types
WHEN EXISTS (SELECT 1 FROM relations WHERE world_id = OLD.world_id AND type_id = OLD.id)
BEGIN
  SELECT RAISE(ABORT, '已有关系引用，不能删除或替换关系类型');
END;

CREATE TRIGGER relations_symmetric_order BEFORE INSERT ON relations
WHEN NEW.source_id > NEW.target_id AND EXISTS (
  SELECT 1 FROM relation_types WHERE world_id = NEW.world_id AND id = NEW.type_id AND is_symmetric = 1
)
BEGIN
  SELECT RAISE(ABORT, '对称关系端点必须按 ID 排序');
END;

CREATE TRIGGER facts_keep_history BEFORE UPDATE ON facts
WHEN OLD.retired_rev IS NOT NULL OR NEW.retired_rev IS NULL
  OR OLD.id IS NOT NEW.id
  OR OLD.world_id IS NOT NEW.world_id
  OR OLD.branch_id IS NOT NEW.branch_id
  OR OLD.from_kind IS NOT NEW.from_kind
  OR OLD.from_tick IS NOT NEW.from_tick
  OR OLD.to_kind IS NOT NEW.to_kind
  OR OLD.to_tick IS NOT NEW.to_tick
  OR OLD.canon_status IS NOT NEW.canon_status
  OR OLD.source IS NOT NEW.source
  OR OLD.created_rev IS NOT NEW.created_rev
  OR OLD.entity_id IS NOT NEW.entity_id
  OR OLD.field_id IS NOT NEW.field_id
  OR OLD.value_state IS NOT NEW.value_state
  OR OLD.text_value IS NOT NEW.text_value
  OR OLD.number_value IS NOT NEW.number_value
  OR OLD.bool_value IS NOT NEW.bool_value
  OR OLD.ref_entity_id IS NOT NEW.ref_entity_id
BEGIN
  SELECT RAISE(ABORT, '历史记录只允许结束一次修订可见性');
END;

CREATE TRIGGER facts_prevent_delete BEFORE DELETE ON facts
BEGIN
  SELECT RAISE(ABORT, '不能删除历史记录');
END;

CREATE TRIGGER relations_keep_history BEFORE UPDATE ON relations
WHEN OLD.retired_rev IS NOT NULL OR NEW.retired_rev IS NULL
  OR OLD.id IS NOT NEW.id
  OR OLD.world_id IS NOT NEW.world_id
  OR OLD.branch_id IS NOT NEW.branch_id
  OR OLD.from_kind IS NOT NEW.from_kind
  OR OLD.from_tick IS NOT NEW.from_tick
  OR OLD.to_kind IS NOT NEW.to_kind
  OR OLD.to_tick IS NOT NEW.to_tick
  OR OLD.canon_status IS NOT NEW.canon_status
  OR OLD.source IS NOT NEW.source
  OR OLD.created_rev IS NOT NEW.created_rev
  OR OLD.type_id IS NOT NEW.type_id
  OR OLD.source_id IS NOT NEW.source_id
  OR OLD.target_id IS NOT NEW.target_id
BEGIN
  SELECT RAISE(ABORT, '历史记录只允许结束一次修订可见性');
END;

CREATE TRIGGER relations_prevent_delete BEFORE DELETE ON relations
BEGIN
  SELECT RAISE(ABORT, '不能删除历史记录');
END;

CREATE TRIGGER revisions_prevent_update BEFORE UPDATE ON revisions
BEGIN
  SELECT RAISE(ABORT, '不能修改创作修订');
END;

CREATE TRIGGER revisions_prevent_delete BEFORE DELETE ON revisions
BEGIN
  SELECT RAISE(ABORT, '不能删除创作修订');
END;

CREATE VIEW current_single_canon_conflicts AS
SELECT fact.world_id, fact.branch_id, fact.entity_id, fact.field_id, fact.id AS fact_id
FROM facts AS fact
JOIN field_definitions AS field ON field.world_id = fact.world_id AND field.id = fact.field_id
WHERE field.cardinality = 'single'
  AND fact.retired_rev IS NULL AND fact.canon_status = 'canon'
  AND fact.from_kind <> 'unknown' AND fact.to_kind <> 'unknown'
  AND EXISTS (
    SELECT 1 FROM facts AS other
    WHERE other.world_id = fact.world_id AND other.branch_id = fact.branch_id
      AND other.entity_id = fact.entity_id AND other.field_id = fact.field_id
      AND other.id <> fact.id AND other.retired_rev IS NULL AND other.canon_status = 'canon'
      AND other.from_kind <> 'unknown' AND other.to_kind <> 'unknown'
      AND (fact.from_kind = 'unbounded' OR other.to_kind = 'unbounded' OR fact.from_tick < other.to_tick)
      AND (other.from_kind = 'unbounded' OR fact.to_kind = 'unbounded' OR other.from_tick < fact.to_tick)
      AND (fact.value_state IS NOT other.value_state OR fact.text_value IS NOT other.text_value
        OR fact.number_value IS NOT other.number_value OR fact.bool_value IS NOT other.bool_value
        OR fact.ref_entity_id IS NOT other.ref_entity_id)
  );

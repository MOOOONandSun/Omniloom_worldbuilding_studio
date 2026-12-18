DROP TRIGGER worlds_keep_coordinates;
DROP TRIGGER worlds_keep_coordinates_on_replace;

CREATE TRIGGER worlds_keep_coordinates BEFORE UPDATE OF id, main_branch_id ON worlds
WHEN OLD.id IS NOT NEW.id OR OLD.main_branch_id IS NOT NEW.main_branch_id
BEGIN
  SELECT RAISE(ABORT, '不能修改项目 ID 或主分支');
END;

CREATE TRIGGER worlds_keep_coordinates_on_replace BEFORE INSERT ON worlds
WHEN EXISTS (
  SELECT 1 FROM worlds WHERE id = NEW.id AND main_branch_id IS NOT NEW.main_branch_id
)
BEGIN
  SELECT RAISE(ABORT, '不能替换项目主分支');
END;

ALTER TABLE documents ADD COLUMN archived_at TEXT;
ALTER TABLE events ADD COLUMN archived_at TEXT;

DROP TRIGGER facts_keep_history;

ALTER TABLE facts ADD COLUMN from_precision INTEGER CHECK (from_precision BETWEEN 0 AND 5);
ALTER TABLE facts ADD COLUMN to_precision INTEGER CHECK (to_precision BETWEEN 0 AND 5);

UPDATE facts
SET from_precision = CASE WHEN from_kind = 'known' THEN 0 ELSE NULL END,
    to_precision = CASE WHEN to_kind = 'known' THEN 0 ELSE NULL END
WHERE (from_kind = 'known' AND from_precision IS NULL)
   OR (to_kind = 'known' AND to_precision IS NULL);

CREATE TRIGGER facts_keep_history BEFORE UPDATE ON facts
WHEN OLD.retired_rev IS NOT NULL OR NEW.retired_rev IS NULL
  OR OLD.id IS NOT NEW.id
  OR OLD.world_id IS NOT NEW.world_id
  OR OLD.branch_id IS NOT NEW.branch_id
  OR OLD.from_kind IS NOT NEW.from_kind
  OR OLD.from_tick IS NOT NEW.from_tick
  OR OLD.from_precision IS NOT NEW.from_precision
  OR OLD.to_kind IS NOT NEW.to_kind
  OR OLD.to_tick IS NOT NEW.to_tick
  OR OLD.to_precision IS NOT NEW.to_precision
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

CREATE TRIGGER facts_validate_precision BEFORE INSERT ON facts
WHEN (NEW.from_kind = 'known') <> (NEW.from_precision IS NOT NULL)
  OR (NEW.to_kind = 'known') <> (NEW.to_precision IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT, '已知时间边界必须提供精度，非已知边界不得设置精度');
END;

DROP TRIGGER relations_keep_history;

ALTER TABLE relations ADD COLUMN from_precision INTEGER CHECK (from_precision BETWEEN 0 AND 5);
ALTER TABLE relations ADD COLUMN to_precision INTEGER CHECK (to_precision BETWEEN 0 AND 5);

UPDATE relations
SET from_precision = CASE WHEN from_kind = 'known' THEN 0 ELSE NULL END,
    to_precision = CASE WHEN to_kind = 'known' THEN 0 ELSE NULL END
WHERE (from_kind = 'known' AND from_precision IS NULL)
   OR (to_kind = 'known' AND to_precision IS NULL);

CREATE TRIGGER relations_keep_history BEFORE UPDATE ON relations
WHEN OLD.retired_rev IS NOT NULL OR NEW.retired_rev IS NULL
  OR OLD.id IS NOT NEW.id
  OR OLD.world_id IS NOT NEW.world_id
  OR OLD.branch_id IS NOT NEW.branch_id
  OR OLD.from_kind IS NOT NEW.from_kind
  OR OLD.from_tick IS NOT NEW.from_tick
  OR OLD.from_precision IS NOT NEW.from_precision
  OR OLD.to_kind IS NOT NEW.to_kind
  OR OLD.to_tick IS NOT NEW.to_tick
  OR OLD.to_precision IS NOT NEW.to_precision
  OR OLD.canon_status IS NOT NEW.canon_status
  OR OLD.source IS NOT NEW.source
  OR OLD.created_rev IS NOT NEW.created_rev
  OR OLD.type_id IS NOT NEW.type_id
  OR OLD.source_id IS NOT NEW.source_id
  OR OLD.target_id IS NOT NEW.target_id
BEGIN
  SELECT RAISE(ABORT, '历史记录只允许结束一次修订可见性');
END;

CREATE TRIGGER relations_validate_precision BEFORE INSERT ON relations
WHEN (NEW.from_kind = 'known') <> (NEW.from_precision IS NOT NULL)
  OR (NEW.to_kind = 'known') <> (NEW.to_precision IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT, '已知时间边界必须提供精度，非已知边界不得设置精度');
END;

DROP INDEX relations_unique_current;
CREATE UNIQUE INDEX relations_unique_current ON relations(
  world_id, branch_id, type_id, source_id, target_id, canon_status,
  from_kind, coalesce(from_tick, 'absent'), coalesce(from_precision, -1),
  to_kind, coalesce(to_tick, 'absent'), coalesce(to_precision, -1)
) WHERE retired_rev IS NULL;

ALTER TABLE events ADD COLUMN start_precision INTEGER NOT NULL DEFAULT 0 CHECK (start_precision BETWEEN 0 AND 5);
ALTER TABLE events ADD COLUMN end_precision INTEGER CHECK (end_precision BETWEEN 0 AND 5);

UPDATE events
SET end_precision = 0
WHERE end_tick IS NOT NULL AND end_precision IS NULL;

CREATE TRIGGER events_validate_precision_insert BEFORE INSERT ON events
WHEN (NEW.end_tick IS NOT NULL) <> (NEW.end_precision IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT, '事件结束时间与结束精度必须同时设置或同时为空');
END;

CREATE TRIGGER events_validate_precision_update BEFORE UPDATE ON events
WHEN (NEW.end_tick IS NOT NULL) <> (NEW.end_precision IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT, '事件结束时间与结束精度必须同时设置或同时为空');
END;

CREATE TABLE calendars (
  id TEXT PRIMARY KEY NOT NULL,
  world_id TEXT NOT NULL REFERENCES worlds(id),
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
  base_tick_scale INTEGER NOT NULL DEFAULT 1 CHECK (base_tick_scale BETWEEN 1 AND 9007199254740991),
  has_year_zero INTEGER NOT NULL DEFAULT 0 CHECK (has_year_zero IN (0, 1)),
  before_era_prefix TEXT NOT NULL DEFAULT '前',
  leap_rule TEXT NOT NULL DEFAULT 'none' CHECK (leap_rule IN ('none')),
  levels_json TEXT NOT NULL CHECK (json_valid(levels_json)),
  UNIQUE (world_id, id),
  UNIQUE (world_id, name)
) STRICT;

CREATE UNIQUE INDEX calendars_one_default ON calendars(world_id) WHERE is_default = 1;

CREATE TABLE calendar_eras (
  id TEXT PRIMARY KEY NOT NULL,
  world_id TEXT NOT NULL REFERENCES worlds(id),
  calendar_id TEXT NOT NULL,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  anchor_tick INTEGER NOT NULL CHECK (anchor_tick BETWEEN -9007199254740991 AND 9007199254740991),
  epoch_tick INTEGER NOT NULL CHECK (epoch_tick BETWEEN -9007199254740991 AND 9007199254740991),
  anchor_event_id TEXT,
  FOREIGN KEY (world_id, calendar_id) REFERENCES calendars(world_id, id) ON DELETE CASCADE,
  FOREIGN KEY (world_id, anchor_event_id) REFERENCES events(world_id, id) ON DELETE RESTRICT,
  CHECK (epoch_tick <= anchor_tick),
  UNIQUE (world_id, id),
  UNIQUE (world_id, calendar_id, name),
  UNIQUE (world_id, calendar_id, anchor_tick)
) STRICT;

CREATE INDEX calendar_eras_by_calendar ON calendar_eras(world_id, calendar_id, anchor_tick);

INSERT INTO calendars (id, world_id, name, is_default, base_tick_scale, has_year_zero, before_era_prefix, leap_rule, levels_json)
SELECT
  lower(hex(randomblob(4))) || '-' ||
  lower(hex(randomblob(2))) || '-' ||
  '4' || substr(lower(hex(randomblob(2))), 2) || '-' ||
  substr('89ab', (random() & 3) + 1, 1) || substr(lower(hex(randomblob(2))), 2) || '-' ||
  lower(hex(randomblob(6))),
  w.id,
  '默认历法',
  1,
  1,
  0,
  '前',
  'none',
  json_array(json_object('name', w.time_unit, 'base', 1))
FROM worlds AS w
WHERE NOT EXISTS (
  SELECT 1 FROM calendars AS c WHERE c.world_id = w.id
);

INSERT INTO calendar_eras (id, world_id, calendar_id, name, anchor_tick, epoch_tick, anchor_event_id)
SELECT
  lower(hex(randomblob(4))) || '-' ||
  lower(hex(randomblob(2))) || '-' ||
  '4' || substr(lower(hex(randomblob(2))), 2) || '-' ||
  substr('89ab', (random() & 3) + 1, 1) || substr(lower(hex(randomblob(2))), 2) || '-' ||
  lower(hex(randomblob(6))),
  c.world_id,
  c.id,
  '纪元',
  0,
  0,
  NULL
FROM calendars AS c
WHERE NOT EXISTS (
  SELECT 1 FROM calendar_eras AS e WHERE e.world_id = c.world_id AND e.calendar_id = c.id
);

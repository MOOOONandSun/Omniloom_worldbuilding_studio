-- Lifecycle metadata only. Keep every existing archive and historical row.
ALTER TABLE branches ADD COLUMN archived_at TEXT CHECK (archived_at IS NULL OR is_main = 0);
ALTER TABLE branches ADD COLUMN version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0);
ALTER TABLE historical_snapshots ADD COLUMN version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0);
ALTER TABLE simulation_experiments ADD COLUMN archived_at TEXT;
ALTER TABLE simulation_experiments ADD COLUMN version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0);
ALTER TABLE simulation_rule_sets ADD COLUMN version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0);

DROP TRIGGER attachments_keep_history;
CREATE TRIGGER attachments_keep_history BEFORE DELETE ON attachments
WHEN OLD.archived_at IS NULL BEGIN
  SELECT RAISE(ABORT, '请先将附件移入回收站');
END;

-- Additive post-V0.2 maintenance; no historical records are rewritten.
CREATE TABLE field_display_names (
  world_id TEXT NOT NULL,
  field_id TEXT NOT NULL,
  display_name TEXT NOT NULL CHECK (length(trim(display_name)) BETWEEN 1 AND 120),
  PRIMARY KEY (world_id, field_id),
  FOREIGN KEY (world_id, field_id) REFERENCES field_definitions(world_id, id) ON DELETE CASCADE
) STRICT;

CREATE TABLE event_effect_reversals (
  world_id TEXT NOT NULL,
  batch_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (world_id, batch_id),
  UNIQUE (world_id, revision),
  FOREIGN KEY (world_id, batch_id) REFERENCES event_effect_batches(world_id, id),
  FOREIGN KEY (world_id, revision) REFERENCES revisions(world_id, seq)
) STRICT;

-- Optional origin IDs let copied projects preserve the identity of acknowledged diagnostics.
-- They are project-local metadata, never a pointer into another project.
CREATE TABLE diagnostic_origins (
  world_id TEXT NOT NULL REFERENCES worlds(id),
  kind TEXT NOT NULL CHECK (kind IN ('fact','relation','cause','batch')),
  record_id TEXT NOT NULL,
  origin_id TEXT NOT NULL,
  PRIMARY KEY (world_id, kind, record_id)
) STRICT;

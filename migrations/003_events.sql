CREATE TABLE events (
  id TEXT PRIMARY KEY NOT NULL,
  world_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  title TEXT NOT NULL CHECK (length(title) > 0),
  description TEXT NOT NULL,
  start_tick INTEGER NOT NULL CHECK (start_tick BETWEEN -9007199254740991 AND 9007199254740991),
  end_tick INTEGER CHECK (end_tick > start_tick AND end_tick <= 9007199254740991),
  location_id TEXT,
  source TEXT NOT NULL,
  canon_status TEXT NOT NULL CHECK (canon_status IN ('canon', 'draft', 'noncanon', 'abandoned')),
  version INTEGER NOT NULL CHECK (version > 0),
  UNIQUE (world_id, id),
  FOREIGN KEY (world_id, branch_id) REFERENCES branches(world_id, id),
  FOREIGN KEY (world_id, location_id) REFERENCES entities(world_id, id)
) STRICT;

CREATE INDEX events_by_scope_and_time ON events(world_id, branch_id, start_tick, id);

CREATE TABLE event_participants (
  world_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  position INTEGER NOT NULL CHECK (position >= 0),
  PRIMARY KEY (world_id, event_id, entity_id),
  UNIQUE (world_id, event_id, position),
  FOREIGN KEY (world_id, event_id) REFERENCES events(world_id, id) ON DELETE CASCADE,
  FOREIGN KEY (world_id, entity_id) REFERENCES entities(world_id, id)
) STRICT;

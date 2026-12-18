-- V0.2 additive history metadata. All earlier world ticks and revisions are left untouched.
CREATE TABLE event_uncertainty (
  world_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  earliest_tick INTEGER CHECK (earliest_tick BETWEEN -9007199254740991 AND 9007199254740991),
  earliest_precision INTEGER CHECK (earliest_precision BETWEEN 0 AND 5),
  latest_tick INTEGER CHECK (latest_tick BETWEEN -9007199254740991 AND 9007199254740991),
  latest_precision INTEGER CHECK (latest_precision BETWEEN 0 AND 5),
  PRIMARY KEY (world_id, event_id),
  FOREIGN KEY (world_id, event_id) REFERENCES events(world_id, id),
  CHECK ((earliest_tick IS NULL) = (latest_tick IS NULL)),
  CHECK ((earliest_tick IS NULL) = (earliest_precision IS NULL)),
  CHECK ((latest_tick IS NULL) = (latest_precision IS NULL)),
  CHECK (earliest_tick <= latest_tick)
) STRICT;

CREATE TABLE event_causality (
  id TEXT PRIMARY KEY NOT NULL,
  world_id TEXT NOT NULL,
  cause_id TEXT NOT NULL,
  effect_id TEXT NOT NULL,
  note TEXT NOT NULL CHECK (length(note) <= 1000),
  CHECK (cause_id <> effect_id),
  UNIQUE (world_id, cause_id, effect_id),
  FOREIGN KEY (world_id, cause_id) REFERENCES events(world_id, id),
  FOREIGN KEY (world_id, effect_id) REFERENCES events(world_id, id)
) STRICT;
CREATE INDEX event_causality_incoming ON event_causality(world_id, effect_id);

CREATE TABLE event_effect_batches (
  id TEXT PRIMARY KEY NOT NULL,
  world_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  event_version INTEGER NOT NULL CHECK (event_version >= 1),
  tick INTEGER NOT NULL CHECK (tick BETWEEN -9007199254740991 AND 9007199254740991),
  precision INTEGER NOT NULL CHECK (precision BETWEEN 0 AND 5),
  signature TEXT NOT NULL CHECK (length(signature) = 64),
  UNIQUE (world_id, id),
  UNIQUE (world_id, revision),
  UNIQUE (world_id, event_id, signature),
  FOREIGN KEY (world_id, event_id) REFERENCES events(world_id, id),
  FOREIGN KEY (world_id, revision) REFERENCES revisions(world_id, seq)
) STRICT;
CREATE INDEX event_effect_history ON event_effect_batches(world_id, event_id, revision);

CREATE TABLE event_effect_items (
  world_id TEXT NOT NULL,
  batch_id TEXT NOT NULL,
  position INTEGER NOT NULL CHECK (position BETWEEN 0 AND 19),
  kind TEXT NOT NULL CHECK (kind IN ('fact', 'relation')),
  operation TEXT NOT NULL CHECK (operation IN ('add', 'end', 'replace')),
  before_fact_id TEXT,
  prefix_fact_id TEXT,
  after_fact_id TEXT,
  before_relation_id TEXT,
  prefix_relation_id TEXT,
  after_relation_id TEXT,
  PRIMARY KEY (world_id, batch_id, position),
  FOREIGN KEY (world_id, batch_id) REFERENCES event_effect_batches(world_id, id),
  FOREIGN KEY (world_id, before_fact_id) REFERENCES facts(world_id, id),
  FOREIGN KEY (world_id, prefix_fact_id) REFERENCES facts(world_id, id),
  FOREIGN KEY (world_id, after_fact_id) REFERENCES facts(world_id, id),
  FOREIGN KEY (world_id, before_relation_id) REFERENCES relations(world_id, id),
  FOREIGN KEY (world_id, prefix_relation_id) REFERENCES relations(world_id, id),
  FOREIGN KEY (world_id, after_relation_id) REFERENCES relations(world_id, id),
  CHECK (kind = 'fact' OR (before_fact_id IS NULL AND prefix_fact_id IS NULL AND after_fact_id IS NULL)),
  CHECK (kind = 'relation' OR (before_relation_id IS NULL AND prefix_relation_id IS NULL AND after_relation_id IS NULL)),
  CHECK ((operation = 'add') = (coalesce(before_fact_id, before_relation_id) IS NULL)),
  CHECK ((operation = 'end') = (coalesce(after_fact_id, after_relation_id) IS NULL)),
  CHECK (operation <> 'add' OR coalesce(prefix_fact_id, prefix_relation_id) IS NULL)
) STRICT;

CREATE TABLE consistency_exceptions (
  world_id TEXT NOT NULL REFERENCES worlds(id),
  issue_id TEXT NOT NULL CHECK (length(issue_id) = 64),
  note TEXT NOT NULL CHECK (length(trim(note)) BETWEEN 1 AND 1000),
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (world_id, issue_id)
) STRICT;

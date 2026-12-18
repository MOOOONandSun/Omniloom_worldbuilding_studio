-- V0.3 backend: project-local universes, frozen branches, maps, cognition and writing.
-- Existing worlds, branches, revisions and historical statement rows are not rewritten.
CREATE TABLE universes (
  id TEXT PRIMARY KEY NOT NULL, world_id TEXT NOT NULL REFERENCES worlds(id),
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 120), summary TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0),
  UNIQUE(world_id,id), UNIQUE(world_id,name)
) STRICT;
CREATE TABLE realms (
  id TEXT PRIMARY KEY NOT NULL, world_id TEXT NOT NULL, universe_id TEXT NOT NULL,
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 120), summary TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0),
  UNIQUE(world_id,id), UNIQUE(world_id,universe_id,id), UNIQUE(world_id,universe_id,name),
  FOREIGN KEY(world_id,universe_id) REFERENCES universes(world_id,id)
) STRICT;
CREATE TABLE worldline_forks (
  world_id TEXT NOT NULL, branch_id TEXT NOT NULL, parent_id TEXT NOT NULL,
  basis_revision INTEGER,
  created_revision INTEGER NOT NULL,
  fork_tick INTEGER NOT NULL CHECK (fork_tick BETWEEN -9007199254740991 AND 9007199254740991),
  universe_id TEXT,
  realm_id TEXT,
  CHECK (branch_id <> parent_id),
  CHECK (basis_revision IS NULL OR basis_revision < created_revision),
  CHECK (realm_id IS NULL OR universe_id IS NOT NULL),
  PRIMARY KEY(world_id,branch_id),
  FOREIGN KEY(world_id,branch_id) REFERENCES branches(world_id,id),
  FOREIGN KEY(world_id,parent_id) REFERENCES branches(world_id,id),
  FOREIGN KEY(world_id,basis_revision) REFERENCES revisions(world_id,seq),
  FOREIGN KEY(world_id,created_revision) REFERENCES revisions(world_id,seq),
  FOREIGN KEY(world_id,universe_id) REFERENCES universes(world_id,id),
  FOREIGN KEY(world_id,universe_id,realm_id) REFERENCES realms(world_id,universe_id,id)
) STRICT;
CREATE INDEX worldline_forks_by_parent ON worldline_forks(world_id,parent_id);
CREATE TABLE historical_snapshots (
  id TEXT PRIMARY KEY NOT NULL, world_id TEXT NOT NULL, branch_id TEXT NOT NULL,
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 120), summary TEXT NOT NULL,
  tick INTEGER NOT NULL CHECK (tick BETWEEN -9007199254740991 AND 9007199254740991), revision INTEGER,
  captured_at TEXT NOT NULL,
  UNIQUE(world_id,id), FOREIGN KEY(world_id,branch_id) REFERENCES branches(world_id,id),
  FOREIGN KEY(world_id,revision) REFERENCES revisions(world_id,seq)
) STRICT;

CREATE TABLE world_maps (
  id TEXT PRIMARY KEY NOT NULL, world_id TEXT NOT NULL, branch_id TEXT NOT NULL,
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 120), summary TEXT NOT NULL,
  width INTEGER NOT NULL CHECK (width BETWEEN 1 AND 16384),
  height INTEGER NOT NULL CHECK (height BETWEEN 1 AND 16384),
  version INTEGER NOT NULL CHECK (version > 0), archived_at TEXT,
  UNIQUE(world_id,id), FOREIGN KEY(world_id,branch_id) REFERENCES branches(world_id,id)
) STRICT;
CREATE TABLE map_layers (
  id TEXT PRIMARY KEY NOT NULL, world_id TEXT NOT NULL, map_id TEXT NOT NULL,
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 120),
  sort_index INTEGER NOT NULL CHECK (sort_index >= 0),
  from_tick INTEGER CHECK (from_tick BETWEEN -9007199254740991 AND 9007199254740991), to_tick INTEGER CHECK (to_tick BETWEEN -9007199254740991 AND 9007199254740991),
  image_mime TEXT CHECK (image_mime IN ('image/png','image/jpeg','image/webp')),
  image_base64 TEXT CHECK (length(image_base64) <= 2796204),
  version INTEGER NOT NULL CHECK (version > 0), archived_at TEXT,
  CHECK (from_tick IS NULL OR to_tick IS NULL OR from_tick < to_tick),
  CHECK ((image_mime IS NULL) = (image_base64 IS NULL)),
  UNIQUE(world_id,id), UNIQUE(world_id,map_id,id),
  FOREIGN KEY(world_id,map_id) REFERENCES world_maps(world_id,id)
) STRICT;
CREATE INDEX map_layers_by_map ON map_layers(world_id,map_id,sort_index);
CREATE TABLE map_markers (
  id TEXT PRIMARY KEY NOT NULL, world_id TEXT NOT NULL, map_id TEXT NOT NULL, layer_id TEXT NOT NULL,
  entity_id TEXT, label TEXT NOT NULL CHECK (length(trim(label)) BETWEEN 1 AND 120), note TEXT NOT NULL,
  x REAL NOT NULL CHECK (x BETWEEN 0 AND 1), y REAL NOT NULL CHECK (y BETWEEN 0 AND 1),
  from_tick INTEGER CHECK (from_tick BETWEEN -9007199254740991 AND 9007199254740991), to_tick INTEGER CHECK (to_tick BETWEEN -9007199254740991 AND 9007199254740991),
  version INTEGER NOT NULL CHECK (version > 0), archived_at TEXT,
  CHECK (from_tick IS NULL OR to_tick IS NULL OR from_tick < to_tick),
  UNIQUE(world_id,id), FOREIGN KEY(world_id,map_id,layer_id) REFERENCES map_layers(world_id,map_id,id),
  FOREIGN KEY(world_id,entity_id) REFERENCES entities(world_id,id)
) STRICT;
CREATE INDEX map_markers_by_layer ON map_markers(world_id,map_id,layer_id);

CREATE TABLE knowledge_records (
  id TEXT PRIMARY KEY NOT NULL, world_id TEXT NOT NULL, branch_id TEXT NOT NULL, holder_id TEXT NOT NULL,
  subject_id TEXT, source_event_id TEXT, basis_fact_id TEXT, received_from_id TEXT,
  claim TEXT NOT NULL CHECK (length(trim(claim)) BETWEEN 1 AND 20000),
  source TEXT NOT NULL CHECK (length(source) <= 500),
  attitude TEXT NOT NULL CHECK (attitude IN ('believes','doubts','rejects','unknown')),
  canon_status TEXT NOT NULL CHECK (canon_status IN ('draft','canon','noncanon','abandoned')),
  learned_tick INTEGER CHECK (learned_tick BETWEEN -9007199254740991 AND 9007199254740991), ended_tick INTEGER CHECK (ended_tick BETWEEN -9007199254740991 AND 9007199254740991),
  version INTEGER NOT NULL CHECK (version > 0), archived_at TEXT,
  CHECK (received_from_id IS NULL OR id <> received_from_id),
  CHECK (learned_tick IS NULL OR ended_tick IS NULL OR learned_tick < ended_tick),
  UNIQUE(world_id,id), UNIQUE(world_id,branch_id,id),
  FOREIGN KEY(world_id,branch_id) REFERENCES branches(world_id,id),
  FOREIGN KEY(world_id,branch_id,received_from_id) REFERENCES knowledge_records(world_id,branch_id,id),
  FOREIGN KEY(world_id,holder_id) REFERENCES entities(world_id,id),
  FOREIGN KEY(world_id,subject_id) REFERENCES entities(world_id,id),
  FOREIGN KEY(world_id,source_event_id) REFERENCES events(world_id,id),
  FOREIGN KEY(world_id,basis_fact_id) REFERENCES facts(world_id,id)
) STRICT;
CREATE INDEX knowledge_by_holder ON knowledge_records(world_id,branch_id,holder_id,learned_tick);

CREATE TABLE novels (
  id TEXT PRIMARY KEY NOT NULL, world_id TEXT NOT NULL REFERENCES worlds(id),
  title TEXT NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 120), summary TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0), archived_at TEXT,
  UNIQUE(world_id,id)
) STRICT;
CREATE TABLE novel_volumes (
  id TEXT PRIMARY KEY NOT NULL, world_id TEXT NOT NULL, novel_id TEXT NOT NULL,
  title TEXT NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 120), outline TEXT NOT NULL,
  position INTEGER NOT NULL CHECK (position >= 0), version INTEGER NOT NULL CHECK (version > 0), archived_at TEXT,
  UNIQUE(world_id,id), UNIQUE(world_id,novel_id,id),
  FOREIGN KEY(world_id,novel_id) REFERENCES novels(world_id,id)
) STRICT;
CREATE INDEX novel_volumes_order ON novel_volumes(world_id,novel_id,position);
CREATE TABLE novel_chapters (
  id TEXT PRIMARY KEY NOT NULL, world_id TEXT NOT NULL, novel_id TEXT NOT NULL, volume_id TEXT NOT NULL,
  title TEXT NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 120), outline TEXT NOT NULL,
  position INTEGER NOT NULL CHECK (position >= 0), version INTEGER NOT NULL CHECK (version > 0), archived_at TEXT,
  UNIQUE(world_id,id), UNIQUE(world_id,novel_id,id),
  FOREIGN KEY(world_id,novel_id,volume_id) REFERENCES novel_volumes(world_id,novel_id,id)
) STRICT;
CREATE INDEX novel_chapters_order ON novel_chapters(world_id,novel_id,volume_id,position);
CREATE TABLE novel_scenes (
  id TEXT PRIMARY KEY NOT NULL, world_id TEXT NOT NULL, novel_id TEXT NOT NULL, chapter_id TEXT NOT NULL, branch_id TEXT,
  title TEXT NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 120), outline TEXT NOT NULL, body TEXT NOT NULL,
  position INTEGER NOT NULL CHECK (position >= 0),
  world_tick INTEGER CHECK (world_tick BETWEEN -9007199254740991 AND 9007199254740991), event_id TEXT,
  version INTEGER NOT NULL CHECK (version > 0), archived_at TEXT,
  CHECK (world_tick IS NULL OR branch_id IS NOT NULL),
  CHECK (event_id IS NULL OR branch_id IS NOT NULL),
  UNIQUE(world_id,id),
  FOREIGN KEY(world_id,novel_id,chapter_id) REFERENCES novel_chapters(world_id,novel_id,id),
  FOREIGN KEY(world_id,branch_id) REFERENCES branches(world_id,id),
  FOREIGN KEY(world_id,event_id) REFERENCES events(world_id,id)
) STRICT;
CREATE INDEX novel_scenes_order ON novel_scenes(world_id,novel_id,chapter_id,position);
CREATE TABLE novel_scene_entities (
  world_id TEXT NOT NULL, scene_id TEXT NOT NULL, entity_id TEXT NOT NULL,
  position INTEGER NOT NULL CHECK (position >= 0),
  PRIMARY KEY (world_id,scene_id,entity_id),
  UNIQUE (world_id,scene_id,position),
  FOREIGN KEY(world_id,scene_id) REFERENCES novel_scenes(world_id,id),
  FOREIGN KEY(world_id,entity_id) REFERENCES entities(world_id,id)
) STRICT;

CREATE TABLE story_threads (
  id TEXT PRIMARY KEY NOT NULL, world_id TEXT NOT NULL REFERENCES worlds(id), novel_id TEXT, character_id TEXT,
  title TEXT NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 120), summary TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('storyline','foreshadowing','characterArc')),
  version INTEGER NOT NULL CHECK (version > 0), archived_at TEXT,
  CHECK ((kind = 'characterArc') = (character_id IS NOT NULL)),
  UNIQUE(world_id,id),
  FOREIGN KEY(world_id,novel_id) REFERENCES novels(world_id,id),
  FOREIGN KEY(world_id,character_id) REFERENCES entities(world_id,id)
) STRICT;
CREATE TABLE story_thread_nodes (
  id TEXT PRIMARY KEY NOT NULL, world_id TEXT NOT NULL, thread_id TEXT NOT NULL, branch_id TEXT,
  scene_id TEXT, event_id TEXT, title TEXT NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 120), note TEXT NOT NULL,
  narrative_order INTEGER NOT NULL CHECK (narrative_order >= 0), world_tick INTEGER CHECK (world_tick BETWEEN -9007199254740991 AND 9007199254740991),
  phase TEXT NOT NULL CHECK (phase IN ('beat','plant','payoff','turningPoint')),
  version INTEGER NOT NULL CHECK (version > 0), archived_at TEXT,
  CHECK (world_tick IS NULL OR branch_id IS NOT NULL),
  CHECK (event_id IS NULL OR branch_id IS NOT NULL),
  UNIQUE(world_id,id),
  FOREIGN KEY(world_id,thread_id) REFERENCES story_threads(world_id,id),
  FOREIGN KEY(world_id,branch_id) REFERENCES branches(world_id,id),
  FOREIGN KEY(world_id,scene_id) REFERENCES novel_scenes(world_id,id),
  FOREIGN KEY(world_id,event_id) REFERENCES events(world_id,id)
) STRICT;
CREATE INDEX story_nodes_order ON story_thread_nodes(world_id,thread_id,narrative_order);

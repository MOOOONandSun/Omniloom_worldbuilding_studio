-- Keep experiments and author approval records separate from authored history.
CREATE TABLE simulation_experiments (
  id TEXT PRIMARY KEY NOT NULL,
  world_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  basis_revision INTEGER,
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
  note TEXT NOT NULL CHECK (length(note) <= 4000),
  start_tick INTEGER NOT NULL CHECK (start_tick BETWEEN -9007199254740991 AND 9007199254740991),
  step_ticks INTEGER NOT NULL CHECK (step_ticks BETWEEN 1 AND 1000000000),
  created_at TEXT NOT NULL,
  UNIQUE (world_id,id),
  FOREIGN KEY (world_id,branch_id) REFERENCES branches(world_id,id),
  FOREIGN KEY (world_id,basis_revision) REFERENCES revisions(world_id,seq)
) STRICT;
CREATE INDEX simulation_experiment_branch_idx ON simulation_experiments(world_id,branch_id,created_at,id);

CREATE TABLE simulation_bindings (
  id TEXT PRIMARY KEY NOT NULL,
  world_id TEXT NOT NULL,
  experiment_id TEXT NOT NULL,
  variable_key TEXT NOT NULL CHECK (length(variable_key) BETWEEN 1 AND 24),
  unit_label TEXT NOT NULL CHECK (length(unit_label) <= 24),
  entity_id TEXT,
  field_id TEXT,
  base_fact_id TEXT,
  initial_json TEXT NOT NULL CHECK (json_valid(initial_json)),
  CHECK ((entity_id IS NULL AND field_id IS NULL AND base_fact_id IS NULL)
    OR (entity_id IS NOT NULL AND field_id IS NOT NULL AND base_fact_id IS NOT NULL)),
  UNIQUE (world_id,experiment_id,variable_key),
  UNIQUE (world_id,experiment_id,entity_id,field_id),
  FOREIGN KEY (world_id,experiment_id) REFERENCES simulation_experiments(world_id,id),
  FOREIGN KEY (world_id,entity_id) REFERENCES entities(world_id,id),
  FOREIGN KEY (world_id,field_id) REFERENCES field_definitions(world_id,id),
  FOREIGN KEY (world_id,base_fact_id) REFERENCES facts(world_id,id)
) STRICT;
CREATE INDEX simulation_binding_field_idx ON simulation_bindings(world_id,field_id);

CREATE TABLE simulation_rule_sets (
  id TEXT PRIMARY KEY NOT NULL,
  world_id TEXT NOT NULL REFERENCES worlds(id),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  summary TEXT NOT NULL CHECK (length(summary) <= 4000),
  created_at TEXT NOT NULL,
  UNIQUE (world_id,id),
  UNIQUE (world_id,name)
) STRICT;

CREATE TABLE simulation_rule_versions (
  id TEXT PRIMARY KEY NOT NULL,
  world_id TEXT NOT NULL,
  rule_set_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  program_json TEXT NOT NULL CHECK (json_valid(program_json)),
  created_at TEXT NOT NULL,
  UNIQUE (world_id,id),
  UNIQUE (world_id,rule_set_id,version),
  FOREIGN KEY (world_id,rule_set_id) REFERENCES simulation_rule_sets(world_id,id)
) STRICT;

CREATE TABLE simulation_runs (
  id TEXT PRIMARY KEY NOT NULL,
  world_id TEXT NOT NULL,
  experiment_id TEXT NOT NULL,
  rule_version_id TEXT,
  builtin_key TEXT,
  engine_version INTEGER NOT NULL CHECK (engine_version = 1),
  config_json TEXT NOT NULL CHECK (json_valid(config_json)),
  program_json TEXT NOT NULL CHECK (json_valid(program_json)),
  result_json TEXT NOT NULL CHECK (json_valid(result_json)),
  fingerprint TEXT NOT NULL CHECK (length(fingerprint)=64),
  state TEXT NOT NULL CHECK (state IN ('pending','accepted','discarded')),
  accepted_revision INTEGER,
  created_at TEXT NOT NULL,
  reviewed_at TEXT,
  CHECK (rule_version_id IS NULL OR builtin_key IS NULL),
  CHECK ((state='pending' AND reviewed_at IS NULL) OR (state<>'pending' AND reviewed_at IS NOT NULL)),
  CHECK ((state='accepted' AND accepted_revision IS NOT NULL) OR (state<>'accepted' AND accepted_revision IS NULL)),
  UNIQUE (world_id,id),
  UNIQUE (world_id,experiment_id,id),
  FOREIGN KEY (world_id,experiment_id) REFERENCES simulation_experiments(world_id,id),
  FOREIGN KEY (world_id,rule_version_id) REFERENCES simulation_rule_versions(world_id,id),
  FOREIGN KEY (world_id,accepted_revision) REFERENCES revisions(world_id,seq)
) STRICT;
CREATE INDEX simulation_runs_experiment_idx ON simulation_runs(world_id,experiment_id,created_at,id);

CREATE TABLE simulation_outputs (
  world_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL CHECK (ordinal>=0),
  kind TEXT NOT NULL CHECK (kind IN ('preservedPrefix','fact','event')),
  fact_id TEXT,
  event_id TEXT,
  CHECK ((kind='event' AND event_id IS NOT NULL AND fact_id IS NULL) OR (kind<>'event' AND fact_id IS NOT NULL AND event_id IS NULL)),
  PRIMARY KEY (world_id,run_id,ordinal),
  UNIQUE (world_id,fact_id),
  UNIQUE (world_id,event_id),
  FOREIGN KEY (world_id,run_id) REFERENCES simulation_runs(world_id,id),
  FOREIGN KEY (world_id,fact_id) REFERENCES facts(world_id,id),
  FOREIGN KEY (world_id,event_id) REFERENCES events(world_id,id)
) STRICT;

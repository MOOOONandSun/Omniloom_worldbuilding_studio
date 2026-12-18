CREATE TABLE documents (
  id TEXT PRIMARY KEY NOT NULL,
  world_id TEXT NOT NULL REFERENCES worlds(id),
  title TEXT NOT NULL CHECK (length(trim(title)) > 0),
  body TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0),
  updated_at TEXT NOT NULL,
  UNIQUE (world_id, id)
) STRICT;

CREATE INDEX documents_recent ON documents(world_id, updated_at DESC, id);

CREATE TABLE document_tags (
  world_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  tag TEXT NOT NULL CHECK (length(trim(tag)) > 0),
  position INTEGER NOT NULL CHECK (position >= 0),
  PRIMARY KEY (world_id, document_id, tag),
  FOREIGN KEY (world_id, document_id) REFERENCES documents(world_id, id) ON DELETE CASCADE
) STRICT;

CREATE TABLE document_links (
  world_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  position INTEGER NOT NULL CHECK (position >= 0),
  PRIMARY KEY (world_id, document_id, entity_id),
  FOREIGN KEY (world_id, document_id) REFERENCES documents(world_id, id) ON DELETE CASCADE,
  FOREIGN KEY (world_id, entity_id) REFERENCES entities(world_id, id)
) STRICT;

CREATE INDEX document_links_entity ON document_links(world_id, entity_id);

CREATE TABLE attachments (
  id TEXT PRIMARY KEY NOT NULL,
  world_id TEXT NOT NULL REFERENCES worlds(id),
  entity_id TEXT,
  document_id TEXT,
  event_id TEXT,
  novel_id TEXT,
  role TEXT NOT NULL CHECK (role IN ('attachment', 'avatar', 'cover')),
  filename TEXT NOT NULL CHECK (length(filename) BETWEEN 1 AND 180),
  description TEXT NOT NULL CHECK (length(description) <= 10000),
  mime TEXT NOT NULL CHECK (mime IN ('image/png', 'image/jpeg', 'image/webp', 'application/pdf', 'text/plain')),
  bytes INTEGER NOT NULL CHECK (bytes BETWEEN 1 AND 10485760),
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
  content_base64 TEXT NOT NULL CHECK (length(content_base64) = 4 * ((bytes + 2) / 3)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT,
  version INTEGER NOT NULL CHECK (version BETWEEN 1 AND 9007199254740991),
  UNIQUE (world_id, id),
  FOREIGN KEY (world_id, entity_id) REFERENCES entities(world_id, id),
  FOREIGN KEY (world_id, document_id) REFERENCES documents(world_id, id),
  FOREIGN KEY (world_id, event_id) REFERENCES events(world_id, id),
  FOREIGN KEY (world_id, novel_id) REFERENCES novels(world_id, id),
  CHECK ((entity_id IS NOT NULL) + (document_id IS NOT NULL) +
         (event_id IS NOT NULL) + (novel_id IS NOT NULL) <= 1),
  CHECK (role = 'attachment' OR (mime IN ('image/png', 'image/jpeg', 'image/webp') AND (
    (role = 'avatar' AND entity_id IS NOT NULL) OR
    (role = 'cover' AND entity_id IS NULL AND document_id IS NULL AND event_id IS NULL)
  )))
) STRICT;

CREATE INDEX attachments_directory ON attachments(world_id, created_at DESC, id);
CREATE UNIQUE INDEX attachments_avatar ON attachments(world_id, entity_id)
  WHERE role = 'avatar' AND archived_at IS NULL;
CREATE UNIQUE INDEX attachments_world_cover ON attachments(world_id)
  WHERE role = 'cover' AND novel_id IS NULL AND archived_at IS NULL;
CREATE UNIQUE INDEX attachments_novel_cover ON attachments(world_id, novel_id)
  WHERE role = 'cover' AND novel_id IS NOT NULL AND archived_at IS NULL;

CREATE TRIGGER attachments_immutable BEFORE UPDATE OF
  id, world_id, entity_id, document_id, event_id, novel_id, role, mime, bytes, sha256, content_base64, created_at
ON attachments BEGIN
  SELECT RAISE(ABORT, '附件归属、角色和原始内容不可修改');
END;

CREATE TRIGGER attachments_keep_history BEFORE DELETE ON attachments BEGIN
  SELECT RAISE(ABORT, '附件只能移入回收站');
END;

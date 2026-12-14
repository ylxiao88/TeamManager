CREATE TABLE members (
  member_id       TEXT PRIMARY KEY,
  display_name    TEXT NOT NULL CHECK (length(trim(display_name)) > 0),
  role            TEXT NOT NULL CHECK (role IN ('owner','member')),
  created_at      INTEGER NOT NULL,
  deleted_at      INTEGER
);

CREATE TABLE devices (
  device_id       TEXT PRIMARY KEY,
  display_name    TEXT NOT NULL,
  member_id       TEXT REFERENCES members(member_id),
  trust_status    TEXT NOT NULL DEFAULT 'pending'
                    CHECK (trust_status IN ('pending','trusted','revoked')),
  first_seen_at   INTEGER NOT NULL,
  last_seen_at    INTEGER,
  is_local        INTEGER NOT NULL DEFAULT 0 CHECK (is_local IN (0,1))
);

CREATE TABLE projects (
  project_id      TEXT PRIMARY KEY,
  name            TEXT NOT NULL CHECK (length(trim(name)) > 0),
  description     TEXT,
  owner_member_id TEXT REFERENCES members(member_id),
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  deleted_at      INTEGER
);

CREATE TABLE tasks (
  task_id       TEXT PRIMARY KEY,
  project_id    TEXT NOT NULL REFERENCES projects(project_id),
  title         TEXT NOT NULL CHECK (length(trim(title)) > 0),
  description   TEXT,
  status        TEXT NOT NULL
                  CHECK (status IN ('todo','in_progress','blocked','done','cancelled')),
  priority      INTEGER NOT NULL DEFAULT 2 CHECK (priority BETWEEN 0 AND 4),
  assignee_member_id TEXT REFERENCES members(member_id),
  due_at        INTEGER,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  deleted_at    INTEGER
);

CREATE INDEX idx_tasks_project  ON tasks(project_id, deleted_at);
CREATE INDEX idx_tasks_assignee ON tasks(assignee_member_id, status);

CREATE TABLE sync_op_log (
  op_id         INTEGER PRIMARY KEY AUTOINCREMENT,
  entity_type   TEXT NOT NULL CHECK (entity_type IN ('project','task','member','device')),
  entity_id     TEXT NOT NULL,
  op_kind       TEXT NOT NULL CHECK (op_kind IN ('create','update','delete')),
  payload_json  TEXT NOT NULL,
  device_id     TEXT NOT NULL,
  actor_seq     INTEGER NOT NULL,
  wall_clock_ms INTEGER NOT NULL,
  crdt_heads_ref TEXT
);

CREATE INDEX idx_oplog_entity ON sync_op_log(entity_type, entity_id);

CREATE TABLE sync_state (
  peer_device_id TEXT PRIMARY KEY,
  last_synced_at INTEGER,
  last_heads     TEXT
);

CREATE TABLE project_members (
  project_id  TEXT NOT NULL REFERENCES projects(project_id),
  member_id   TEXT NOT NULL REFERENCES members(member_id),
  permission  TEXT NOT NULL CHECK (permission IN ('owner','editor','viewer')),
  granted_at  INTEGER NOT NULL,
  PRIMARY KEY (project_id, member_id)
);

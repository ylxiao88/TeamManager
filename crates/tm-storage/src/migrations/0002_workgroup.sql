CREATE TABLE workgroup_state (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  group_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK(revision>0),
  public_json TEXT NOT NULL
);
CREATE TABLE workgroup_network (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  port INTEGER NOT NULL CHECK(port BETWEEN 1 AND 65535)
);
CREATE TABLE workgroup_quarantine (singleton INTEGER PRIMARY KEY CHECK(singleton=1));

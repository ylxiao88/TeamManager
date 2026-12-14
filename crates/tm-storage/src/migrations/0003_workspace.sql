-- Keep the phase-one tables, identity, device grants and operation log intact.
CREATE TABLE workspace_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    revision INTEGER NOT NULL CHECK (revision >= 0),
    document_json TEXT NOT NULL
);

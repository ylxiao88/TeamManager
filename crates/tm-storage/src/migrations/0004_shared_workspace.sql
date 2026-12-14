CREATE TABLE shared_workspace (
    group_id TEXT PRIMARY KEY,
    revision INTEGER NOT NULL CHECK (revision > 0),
    document_json TEXT NOT NULL
);

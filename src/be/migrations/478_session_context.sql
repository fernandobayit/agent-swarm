-- A membership is an explicit grant, never a backfill from a folder name.
-- A fresh membership id prevents rejoining from reviving withdrawn publications.
CREATE TABLE session_context_members (
  root_id TEXT PRIMARY KEY REFERENCES agent_tasks(id) ON DELETE CASCADE,
  member_id TEXT NOT NULL UNIQUE,
  owner_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  group_path TEXT NOT NULL
);
CREATE INDEX context_path ON session_context_members(owner_id,group_path);
CREATE INDEX context_members ON session_context_members(group_id);
CREATE TABLE session_context_notes (
  id TEXT PRIMARY KEY,
  root_id TEXT REFERENCES agent_tasks(id) ON DELETE CASCADE,
  member_id TEXT,
  author TEXT NOT NULL,
  created TEXT NOT NULL,
  payload TEXT NOT NULL,
  CHECK (root_id IS NOT NULL OR member_id IS NULL)
);
CREATE INDEX context_notes_root ON session_context_notes(root_id,created);
CREATE INDEX context_notes_member ON session_context_notes(member_id,created);
CREATE TABLE session_context_tokens (
  token_id TEXT PRIMARY KEY REFERENCES session_tokens(id) ON DELETE CASCADE,
  root_id TEXT NOT NULL REFERENCES agent_tasks(id) ON DELETE CASCADE,
  member_id TEXT
);

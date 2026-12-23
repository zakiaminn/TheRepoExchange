-- github's id and current name for each listing, so a repo listed under an old name and its
-- current one can be matched. github_node_id is the same column 002 adds. the worker fills
-- both in on its next pass.
-- safe to run more than once.

ALTER TABLE repositories
  ADD COLUMN IF NOT EXISTS github_node_id TEXT,
  ADD COLUMN IF NOT EXISTS github_name    TEXT;

CREATE INDEX IF NOT EXISTS idx_repositories_github_node_id
  ON repositories (github_node_id)
  WHERE github_node_id IS NOT NULL;

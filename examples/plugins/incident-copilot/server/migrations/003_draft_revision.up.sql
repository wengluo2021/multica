CREATE TABLE IF NOT EXISTS incident_draft_revision (
  workspace_id uuid NOT NULL,
  issue_id uuid NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  content_json jsonb NOT NULL CHECK (jsonb_typeof(content_json) = 'object'),
  updated_by uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (workspace_id, issue_id, version)
);

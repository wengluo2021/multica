CREATE TABLE IF NOT EXISTS incident_local_ticket (
  workspace_id uuid NOT NULL,
  issue_id uuid NOT NULL,
  correlation_id uuid NOT NULL,
  external_id text NOT NULL UNIQUE,
  content_json jsonb NOT NULL CHECK (jsonb_typeof(content_json) = 'object'),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (workspace_id, issue_id, correlation_id)
);

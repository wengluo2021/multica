CREATE TABLE IF NOT EXISTS incident_ticket_operation (
  workspace_id uuid NOT NULL,
  issue_id uuid NOT NULL,
  provider text NOT NULL CHECK (provider = 'local_demo'),
  id uuid NOT NULL UNIQUE,
  state text NOT NULL CHECK (state IN ('approved', 'submitting', 'submitted', 'needs_reconcile', 'failed')),
  snapshot_json jsonb NOT NULL CHECK (jsonb_typeof(snapshot_json) = 'object'),
  approved_by uuid NOT NULL,
  external_id text CHECK (length(external_id) BETWEEN 1 AND 200),
  started_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (workspace_id, issue_id, provider),
  CHECK ((state = 'submitted') = (external_id IS NOT NULL)),
  CHECK ((state = 'approved') = (started_at IS NULL))
);

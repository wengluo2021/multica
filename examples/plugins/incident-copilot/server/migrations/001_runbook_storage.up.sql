CREATE TABLE incident_runbook (
    workspace_id uuid NOT NULL,
    corpus text NOT NULL,
    document_id text NOT NULL,
    source text NOT NULL,
    content_hash text NOT NULL,
    raw text NOT NULL,
    metadata jsonb NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, corpus, document_id)
);

CREATE TABLE incident_runbook_chunk (
    workspace_id uuid NOT NULL,
    corpus text NOT NULL,
    document_id text NOT NULL,
    chunk_id text NOT NULL,
    content text NOT NULL,
    embedding_text text NOT NULL,
    content_hash text NOT NULL,
    document_hash text NOT NULL,
    chunking_version text NOT NULL,
    metadata jsonb NOT NULL,
    PRIMARY KEY (workspace_id, corpus, document_id, chunk_id)
);

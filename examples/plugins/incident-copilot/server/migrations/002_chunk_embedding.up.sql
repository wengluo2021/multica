CREATE EXTENSION IF NOT EXISTS vector;

ALTER TABLE incident_runbook_chunk
    ADD COLUMN embedding vector(512),
    ADD COLUMN embedding_model text,
    ADD COLUMN embedding_revision text,
    ADD COLUMN embedding_quantization text,
    ADD COLUMN embedding_processing text,
    ADD COLUMN embedding_artifact_sha256 text,
    ADD COLUMN embedding_input_hash text,
    ADD COLUMN embedded_at timestamptz,
    ADD CONSTRAINT incident_chunk_embedding_complete CHECK (
        (embedding IS NULL AND embedding_model IS NULL AND embedding_revision IS NULL
            AND embedding_quantization IS NULL AND embedding_processing IS NULL
            AND embedding_artifact_sha256 IS NULL AND embedding_input_hash IS NULL AND embedded_at IS NULL)
        OR
        (embedding IS NOT NULL AND embedding_model IS NOT NULL AND length(trim(embedding_model)) > 0
            AND embedding_revision IS NOT NULL AND length(trim(embedding_revision)) > 0
            AND embedding_quantization IS NOT NULL AND length(trim(embedding_quantization)) > 0
            AND embedding_processing IS NOT NULL AND length(trim(embedding_processing)) > 0
            AND embedding_artifact_sha256 IS NOT NULL AND embedding_artifact_sha256 ~ '^[a-f0-9]{64}$'
            AND embedding_input_hash IS NOT NULL AND embedding_input_hash ~ '^[a-f0-9]{64}$'
            AND embedded_at IS NOT NULL)
    );

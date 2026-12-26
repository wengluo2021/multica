import type { Client } from "pg";
import { z } from "zod";
import { chunkRunbook, type Runbook } from "./runbooks.ts";

export async function importRunbooks(client: Client, workspaceId: string, corpus: string, books: Runbook[]) {
  z.string().uuid().parse(workspaceId);
  z.string().regex(/^[a-z][a-z0-9-]{0,63}$/).parse(corpus);
  if (!books.length) throw new Error("Refusing empty corpus import");
  const ids = books.map((book) => book.documentId);
  if (new Set(ids).size !== ids.length) throw new Error("Duplicate document IDs");
  const prepared = books.map((book) => ({ book, chunks: chunkRunbook(book) }));
  await client.query("BEGIN");
  try {
    await client.query("SELECT pg_advisory_xact_lock(71251, 1)");
    for (const { book, chunks } of prepared) {
      await client.query(`INSERT INTO incident_runbook
        (workspace_id, corpus, document_id, source, content_hash, raw, metadata)
        VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)
        ON CONFLICT (workspace_id, corpus, document_id) DO UPDATE SET
          source=EXCLUDED.source, content_hash=EXCLUDED.content_hash, raw=EXCLUDED.raw,
          metadata=EXCLUDED.metadata, updated_at=now()
        WHERE (incident_runbook.source, incident_runbook.content_hash, incident_runbook.raw, incident_runbook.metadata)
          IS DISTINCT FROM (EXCLUDED.source, EXCLUDED.content_hash, EXCLUDED.raw, EXCLUDED.metadata)`,
      [workspaceId, corpus, book.documentId, book.source, book.contentHash, book.raw,
        JSON.stringify({ title: book.title, services: book.services, tags: book.tags, updated: book.updated })]);
      for (const chunk of chunks) {
        const { content, embeddingText, contentHash, documentHash, chunkingVersion, ...metadata } = chunk;
        await client.query(`INSERT INTO incident_runbook_chunk
          (workspace_id, corpus, document_id, chunk_id, content, embedding_text, content_hash, document_hash, chunking_version, metadata)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb)
          ON CONFLICT (workspace_id, corpus, document_id, chunk_id) DO UPDATE SET
            content=EXCLUDED.content, embedding_text=EXCLUDED.embedding_text, content_hash=EXCLUDED.content_hash,
            document_hash=EXCLUDED.document_hash, chunking_version=EXCLUDED.chunking_version, metadata=EXCLUDED.metadata,
            embedding=CASE WHEN incident_runbook_chunk.embedding_text = EXCLUDED.embedding_text
              AND incident_runbook_chunk.chunking_version = EXCLUDED.chunking_version THEN incident_runbook_chunk.embedding ELSE NULL END,
            embedding_model=CASE WHEN incident_runbook_chunk.embedding_text = EXCLUDED.embedding_text
              AND incident_runbook_chunk.chunking_version = EXCLUDED.chunking_version THEN incident_runbook_chunk.embedding_model ELSE NULL END,
            embedding_revision=CASE WHEN incident_runbook_chunk.embedding_text = EXCLUDED.embedding_text
              AND incident_runbook_chunk.chunking_version = EXCLUDED.chunking_version THEN incident_runbook_chunk.embedding_revision ELSE NULL END,
            embedding_quantization=CASE WHEN incident_runbook_chunk.embedding_text = EXCLUDED.embedding_text
              AND incident_runbook_chunk.chunking_version = EXCLUDED.chunking_version THEN incident_runbook_chunk.embedding_quantization ELSE NULL END,
            embedding_processing=CASE WHEN incident_runbook_chunk.embedding_text = EXCLUDED.embedding_text
              AND incident_runbook_chunk.chunking_version = EXCLUDED.chunking_version THEN incident_runbook_chunk.embedding_processing ELSE NULL END,
            embedding_artifact_sha256=CASE WHEN incident_runbook_chunk.embedding_text = EXCLUDED.embedding_text
              AND incident_runbook_chunk.chunking_version = EXCLUDED.chunking_version THEN incident_runbook_chunk.embedding_artifact_sha256 ELSE NULL END,
            embedding_input_hash=CASE WHEN incident_runbook_chunk.embedding_text = EXCLUDED.embedding_text
              AND incident_runbook_chunk.chunking_version = EXCLUDED.chunking_version THEN incident_runbook_chunk.embedding_input_hash ELSE NULL END,
            embedded_at=CASE WHEN incident_runbook_chunk.embedding_text = EXCLUDED.embedding_text
              AND incident_runbook_chunk.chunking_version = EXCLUDED.chunking_version THEN incident_runbook_chunk.embedded_at ELSE NULL END
          WHERE (incident_runbook_chunk.content, incident_runbook_chunk.embedding_text, incident_runbook_chunk.document_hash,
            incident_runbook_chunk.content_hash, incident_runbook_chunk.chunking_version, incident_runbook_chunk.metadata)
            IS DISTINCT FROM (EXCLUDED.content, EXCLUDED.embedding_text, EXCLUDED.document_hash,
            EXCLUDED.content_hash, EXCLUDED.chunking_version, EXCLUDED.metadata)`,
        [workspaceId, corpus, book.documentId, chunk.chunkId, content, embeddingText, contentHash,
          documentHash, chunkingVersion, JSON.stringify(metadata)]);
      }
      await client.query(`DELETE FROM incident_runbook_chunk WHERE workspace_id=$1 AND corpus=$2
        AND document_id=$3 AND NOT (chunk_id = ANY($4::text[]))`,
      [workspaceId, corpus, book.documentId, chunks.map((chunk) => chunk.chunkId)]);
    }
    const deletedChunks = await client.query(`DELETE FROM incident_runbook_chunk WHERE workspace_id=$1 AND corpus=$2
      AND NOT (document_id = ANY($3::text[]))`, [workspaceId, corpus, ids]);
    const deletedDocuments = await client.query(`DELETE FROM incident_runbook WHERE workspace_id=$1 AND corpus=$2
      AND NOT (document_id = ANY($3::text[]))`, [workspaceId, corpus, ids]);
    await client.query("COMMIT");
    return { documents: books.length, chunks: prepared.reduce((sum, entry) => sum + entry.chunks.length, 0),
      removedDocuments: deletedDocuments.rowCount, removedDocumentChunks: deletedChunks.rowCount };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

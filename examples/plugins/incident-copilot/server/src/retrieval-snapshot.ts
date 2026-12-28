import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Client } from "pg";
import { embeddingFingerprint, embeddingInputHash, validateVector } from "./embed-runbooks.ts";
import { chunkRunbook, type Runbook } from "./runbooks.ts";

export async function verifyRetrievalSnapshot(client: Client, workspace: string, books: Runbook[]) {
  const documents = await client.query(`SELECT document_id, source, content_hash, raw, metadata
    FROM incident_runbook WHERE workspace_id=$1 AND corpus='demo-runbooks' ORDER BY document_id`, [workspace]);
  const expectedDocuments = [...books].sort((a, b) => a.documentId < b.documentId ? -1 : a.documentId > b.documentId ? 1 : 0)
    .map((book) => ({ document_id: book.documentId, source: book.source,
    content_hash: book.contentHash, raw: book.raw,
    metadata: { title: book.title, services: book.services, tags: book.tags, updated: book.updated } }));
  if (!isDeepStrictEqual(documents.rows, expectedDocuments)) throw new Error("Database documents differ from freeze");
  const stored = await client.query(`SELECT document_id, chunk_id, content, embedding_text, content_hash,
    document_hash, chunking_version, metadata, embedding::text, embedding_model, embedding_revision,
    embedding_quantization, embedding_processing, embedding_artifact_sha256, embedding_input_hash
    FROM incident_runbook_chunk WHERE workspace_id=$1 AND corpus='demo-runbooks' ORDER BY document_id, chunk_id`, [workspace]);
  const chunks = books.flatMap((book) => chunkRunbook(book)).sort((a, b) => a.documentId < b.documentId ? -1
    : a.documentId > b.documentId ? 1 : a.chunkId < b.chunkId ? -1 : a.chunkId > b.chunkId ? 1 : 0);
  if (stored.rows.length !== chunks.length) throw new Error("Database chunk count differs from freeze");
  const fp = embeddingFingerprint;
  for (const [index, chunk] of chunks.entries()) {
    const { content, embeddingText, contentHash, documentHash, chunkingVersion, ...metadata } = chunk;
    const row = stored.rows[index];
    const { embedding, ...identity } = row;
    const expected = { document_id: chunk.documentId, chunk_id: chunk.chunkId, content, embedding_text: embeddingText,
      content_hash: contentHash, document_hash: documentHash, chunking_version: chunkingVersion,
      metadata: JSON.parse(JSON.stringify(metadata)),
      embedding_model: fp.model, embedding_revision: fp.revision, embedding_quantization: fp.quantization,
      embedding_processing: fp.processing, embedding_artifact_sha256: fp.artifactSha256,
      embedding_input_hash: embeddingInputHash(embeddingText) };
    if (!isDeepStrictEqual(identity, expected) || typeof embedding !== "string") {
      throw new Error("Database chunk or embedding fingerprint differs from freeze");
    }
    validateVector(JSON.parse(embedding));
  }
  return { documents: documents.rows.length, chunks: stored.rows.length,
    sha256: createHash("sha256").update(JSON.stringify({ documents: documents.rows, chunks: stored.rows })).digest("hex") };
}

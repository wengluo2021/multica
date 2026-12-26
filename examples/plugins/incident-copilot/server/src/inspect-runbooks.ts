import { fileURLToPath } from "node:url";
import { chunkRunbook, loadRunbooks } from "./runbooks.ts";

const directory = fileURLToPath(new URL("../../runbooks/", import.meta.url));
const books = await loadRunbooks(directory);
const output = books.map((book) => {
  const chunks = chunkRunbook(book);
  return {
    documentId: book.documentId, source: book.source, title: book.title,
    chunks: chunks.map((chunk) => ({
      chunkId: chunk.chunkId, headingPath: chunk.headingPath,
      stepId: chunk.stepId, startLine: chunk.startLine, endLine: chunk.endLine,
      characterCount: chunk.characterCount, oversized: chunk.oversized,
    })),
  };
});
console.log(JSON.stringify({
  documents: books.length,
  chunks: output.reduce((sum, book) => sum + book.chunks.length, 0),
  runbooks: output,
}, null, 2));

import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { parseDocument } from "yaml";
import { z } from "zod";

const metadataSchema = z.object({
  id: z.string().regex(/^RB-[A-Z]+-\d{3}$/),
  title: z.string().trim().min(1),
  service: z.string().trim().min(1),
  tags: z.array(z.string().trim().min(1)).min(1),
  updated: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => {
    const date = new Date(`${value}T00:00:00Z`);
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
  }, "Invalid calendar date"),
}).strict();

export interface RunbookSection {
  headingPath: string[];
  stepId?: string;
  startOffset: number;
  endOffset: number;
}

export interface Runbook {
  documentId: string;
  title: string;
  services: string[];
  tags: string[];
  updated: string;
  source: string;
  raw: string;
  contentHash: string;
  sections: RunbookSection[];
}

export interface RunbookChunk extends RunbookSection {
  chunkId: string;
  documentId: string;
  title: string;
  services: string[];
  tags: string[];
  updated: string;
  source: string;
  startLine: number;
  endLine: number;
  content: string;
  embeddingText: string;
  contentHash: string;
  documentHash: string;
  characterCount: number;
  oversized: boolean;
  chunkingVersion: "markdown-steps-v1";
}

interface SourceLine { text: string; start: number; end: number }

function linesOf(raw: string): SourceLine[] {
  const lines: SourceLine[] = [];
  let offset = 0;
  for (const text of raw.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    lines.push({ text: text.replace(/\r?\n$/, ""), start: offset, end: offset + text.length });
    offset += text.length;
  }
  return lines;
}

function hash(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

function trimRange(raw: string, start: number, end: number) {
  const text = raw.slice(start, end);
  const leading = text.length - text.trimStart().length;
  return { startOffset: start + leading, endOffset: start + text.trimEnd().length };
}

function fenceStart(text: string) {
  return /^ {0,3}(`{3,}|~{3,})/.exec(text)?.[1];
}

function closesFence(text: string, fence: string) {
  return new RegExp(`^ {0,3}${fence[0]}{${fence.length},}\\s*$`).test(text);
}

export function parseRunbook(raw: string, source: string): Runbook {
  if (!source || source.startsWith("/") || source.includes("\\") || source.split("/").includes("..")) {
    throw new Error("Runbook source must be a relative path without parent traversal");
  }
  const lines = linesOf(raw);
  if (lines[0]?.text !== "---") throw new Error(`${source}: missing YAML frontmatter`);
  const closing = lines.findIndex((line, index) => index > 0 && line.text === "---");
  if (closing < 0) throw new Error(`${source}: unclosed YAML frontmatter`);
  const yaml = parseDocument(raw.slice(lines[0].end, lines[closing].start), { uniqueKeys: true });
  if (yaml.errors.length) throw new Error(`${source}: invalid YAML frontmatter`);
  const result = metadataSchema.safeParse(yaml.toJS({ maxAliasCount: 0 }));
  if (!result.success) throw new Error(`${source}: invalid runbook metadata: ${result.error.message}`);
  const metadata = result.data;
  const sections: RunbookSection[] = [];
  const headings: { level: number; title: string }[] = [];
  const stepIds = new Set<string>();
  let sectionStart = lines[closing].end;
  let currentStep: string | undefined;
  let fence: string | undefined;
  let foundTitle = false;
  const finishSection = (end: number) => {
    const range = trimRange(raw, sectionStart, end);
    if (range.endOffset <= range.startOffset) return;
    sections.push({ ...range, headingPath: headings.map((heading) => heading.title), stepId: currentStep });
  };

  for (const line of lines.slice(closing + 1)) {
    if (fence) {
      if (closesFence(line.text, fence)) fence = undefined;
      continue;
    }
    const opening = fenceStart(line.text);
    if (opening) { fence = opening; continue; }
    const heading = /^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line.text);
    if (!heading) continue;
    finishSection(line.start);
    const level = heading[1].length;
    const title = heading[2];
    if (level === 1) {
      if (foundTitle || title !== metadata.title) throw new Error(`${source}: expected one H1 matching metadata title`);
      foundTitle = true;
    }
    while (headings.length && headings[headings.length - 1].level >= level) headings.pop();
    headings.push({ level, title });
    if (level <= 3) currentStep = undefined;
    const step = /^([A-Z]+-\d{2})[：:]\s*/.exec(title)?.[1];
    if (step) {
      if (stepIds.has(step)) throw new Error(`${source}: duplicate step ID ${step}`);
      stepIds.add(step);
      currentStep = step;
    }
    sectionStart = line.end;
  }
  if (fence) throw new Error(`${source}: unclosed fenced code block`);
  finishSection(raw.length);
  if (!foundTitle || !sections.length) throw new Error(`${source}: missing title or body`);
  return {
    documentId: metadata.id, title: metadata.title,
    services: metadata.service.split(",").map((service) => service.trim()).filter(Boolean),
    tags: metadata.tags, updated: metadata.updated, source, raw,
    contentHash: hash(raw), sections,
  };
}

interface Block { startOffset: number; endOffset: number; atomic: boolean }

function blocksOf(raw: string, section: RunbookSection): Block[] {
  const lines = linesOf(raw.slice(section.startOffset, section.endOffset));
  const blocks: Block[] = [];
  let start = -1;
  let atomic = false;
  let fence: string | undefined;
  const finish = (end: number) => {
    if (start < 0) return;
    const range = trimRange(raw, section.startOffset + start, section.startOffset + end);
    blocks.push({ ...range, atomic });
    start = -1;
    atomic = false;
  };
  for (const line of lines) {
    if (fence) {
      if (closesFence(line.text, fence)) { fence = undefined; finish(line.end); }
      continue;
    }
    if (!line.text.trim()) {
      // Blank lines inside a list stay with the list, including indented continuations.
      if (!atomic) finish(line.start);
      continue;
    }
    const opening = fenceStart(line.text);
    const list = /^\s*(?:[-+*]|\d+[.)])\s+/.test(line.text);
    if (opening) {
      finish(line.start);
      start = line.start;
      atomic = true;
      fence = opening;
      continue;
    }
    if (atomic && !list && !/^\s{2,}\S/.test(line.text)) finish(line.start);
    if (list && start >= 0 && !atomic) finish(line.start);
    if (start < 0) start = line.start;
    if (list || /^ {4}\S/.test(line.text) || /^\s*\|/.test(line.text)) atomic = true;
  }
  finish(section.endOffset - section.startOffset);
  return blocks;
}

export interface ChunkOptions { maxCharacters?: number; overlapCharacters?: number }

export function chunkRunbook(runbook: Runbook, options: ChunkOptions = {}): RunbookChunk[] {
  const max = options.maxCharacters ?? 600;
  const overlap = options.overlapCharacters ?? 60;
  if (!Number.isInteger(max) || max < 32 || !Number.isInteger(overlap) || overlap < 0 || overlap >= max) {
    throw new Error("Invalid chunk size or overlap");
  }
  const raw = runbook.raw;
  const chunks: RunbookChunk[] = [];
  const characterCount = (start: number, end: number) => Array.from(raw.slice(start, end)).length;
  const lineAt = (offset: number) => raw.slice(0, offset).split("\n").length;

  runbook.sections.forEach((section, sectionIndex) => {
    const ranges: { startOffset: number; endOffset: number }[] = [];
    if (characterCount(section.startOffset, section.endOffset) <= max) {
      ranges.push(section);
    } else {
      let pending: { startOffset: number; endOffset: number } | undefined;
      const flush = () => { if (pending) ranges.push(pending); pending = undefined; };
      for (const block of blocksOf(raw, section)) {
        if (characterCount(block.startOffset, block.endOffset) > max) {
          flush();
          if (block.atomic) { ranges.push(block); continue; }
          const points = Array.from(raw.slice(block.startOffset, block.endOffset));
          const offsets = [block.startOffset];
          for (const point of points) offsets.push(offsets[offsets.length - 1] + point.length);
          let start = 0;
          while (start < points.length) {
            let end = Math.min(start + max, points.length);
            if (end < points.length) {
              for (let index = end - 1; index >= start + Math.floor(max / 2); index--) {
                if (/[。！？.!?；;\n]/u.test(points[index])) { end = index + 1; break; }
              }
            }
            const range = trimRange(raw, offsets[start], offsets[end]);
            if (range.endOffset > range.startOffset) ranges.push(range);
            if (end === points.length) break;
            start = Math.max(start + 1, end - overlap);
          }
        } else if (pending && characterCount(pending.startOffset, block.endOffset) <= max) {
          pending.endOffset = block.endOffset;
        } else {
          flush();
          pending = { startOffset: block.startOffset, endOffset: block.endOffset };
        }
      }
      flush();
    }
    ranges.forEach((range, part) => {
      const content = raw.slice(range.startOffset, range.endOffset);
      const count = Array.from(content).length;
      chunks.push({
        ...section, ...range,
        chunkId: `${runbook.documentId}:s${sectionIndex + 1}:${section.stepId ?? "section"}:${part + 1}`,
        documentId: runbook.documentId, title: runbook.title, services: runbook.services,
        tags: runbook.tags, updated: runbook.updated, source: runbook.source,
        startLine: lineAt(range.startOffset), endLine: lineAt(range.endOffset - 1),
        content, contentHash: hash(content), documentHash: runbook.contentHash,
        embeddingText: `手册：${runbook.title}\n服务：${runbook.services.join("、")}\n章节：${section.headingPath.join(" > ")}\n\n${content}`,
        characterCount: count, oversized: count > max, chunkingVersion: "markdown-steps-v1",
      });
    });
  });
  return chunks;
}

export async function loadRunbooks(directory: string): Promise<Runbook[]> {
  const entries = (await readdir(directory, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .sort((a, b) => a.name.localeCompare(b.name, "en"));
  if (!entries.length) throw new Error("Runbook directory contains no Markdown files");
  const runbooks: Runbook[] = [];
  const ids = new Set<string>();
  for (const entry of entries) {
    const book = parseRunbook(await readFile(join(directory, entry.name), "utf8"), `runbooks/${basename(entry.name)}`);
    if (ids.has(book.documentId)) throw new Error(`Duplicate runbook ID: ${book.documentId}`);
    ids.add(book.documentId);
    runbooks.push(book);
  }
  return runbooks;
}

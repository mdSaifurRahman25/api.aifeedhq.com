import { docs_v1 } from 'googleapis';
import { getDocsClient, GoogleConfigError } from './googleAuth.service.js';

const BRAIN_CACHE_TTL_MS = 5 * 60 * 1000;

export interface CachedBrain {
  documentId: string;
  title: string;
  content: string;
  fetchedAt: Date;
  expiresAt: Date;
}

export interface BrainResult extends CachedBrain {
  cached: boolean;
}

const brainCache = new Map<string, CachedBrain>();

function extractParagraphText(paragraph: docs_v1.Schema$Paragraph): string {
  const parts: string[] = [];
  for (const elem of paragraph.elements || []) {
    const text = elem.textRun?.content;
    if (text) {
      parts.push(text);
    }
  }

  const raw = parts.join('').replace(/\n+$/, '');
  if (!raw.trim()) {
    return '';
  }

  const namedStyle = paragraph.paragraphStyle?.namedStyleType || '';
  if (namedStyle === 'HEADING_1') return `# ${raw.trim()}`;
  if (namedStyle === 'HEADING_2') return `## ${raw.trim()}`;
  if (namedStyle === 'HEADING_3') return `### ${raw.trim()}`;
  if (paragraph.bullet) return `- ${raw.trim()}`;

  return raw;
}

function extractStructuralElements(elements: docs_v1.Schema$StructuralElement[] = []): string[] {
  const lines: string[] = [];

  for (const element of elements) {
    if (element.paragraph) {
      const line = extractParagraphText(element.paragraph);
      if (line) {
        lines.push(line);
      }
    } else if (element.table) {
      for (const row of element.table.tableRows || []) {
        const cellTexts = (row.tableCells || []).map((cell) =>
          extractStructuralElements(cell.content).join(' / ').trim(),
        );
        const joined = cellTexts.filter(Boolean).join(' | ');
        if (joined) {
          lines.push(joined);
        }
      }
    }
  }

  return lines;
}

/**
 * Fetches the live "AI Brain" instructions from Google Docs API v1 with a 5-minute cache.
 */
export async function getAiBrain(
  documentId: string,
  options: { forceRefresh?: boolean } = {},
): Promise<BrainResult> {
  const docId = documentId.trim();
  if (!docId) {
    throw new GoogleConfigError('Google Doc Brain ID is not configured.', 400);
  }

  const now = Date.now();
  const existing = brainCache.get(docId);

  if (!options.forceRefresh && existing && existing.expiresAt.getTime() > now) {
    return {
      ...existing,
      cached: true,
    };
  }

  const docs = getDocsClient();
  const response = await docs.documents.get({ documentId: docId });
  const doc = response.data;

  const lines = extractStructuralElements(doc.body?.content);
  const content = lines.join('\n').trim();
  const fetchedAt = new Date(now);
  const expiresAt = new Date(now + BRAIN_CACHE_TTL_MS);

  const record: CachedBrain = {
    documentId: docId,
    title: doc.title || 'AI Brain',
    content,
    fetchedAt,
    expiresAt,
  };

  brainCache.set(docId, record);

  return {
    ...record,
    cached: false,
  };
}

/**
 * Clears cached Google Doc AI Brain content for one document or all cached documents.
 */
export function invalidateBrainCache(documentId?: string): void {
  if (documentId) {
    brainCache.delete(documentId.trim());
    return;
  }
  brainCache.clear();
}

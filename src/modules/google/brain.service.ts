import { docs_v1 } from 'googleapis';
import { cacheDel, cacheGetJson, cacheSetJson } from '../../config/redis.js';
import { getDocsClient, GoogleConfigError, mapGoogleApiError } from './googleAuth.service.js';

const BRAIN_CACHE_TTL_SECONDS = 5 * 60;
const BRAIN_CACHE_TTL_MS = BRAIN_CACHE_TTL_SECONDS * 1000;

export interface CachedBrain {
  documentId: string;
  title: string;
  content: string;
  fetchedAt: string;
  expiresAt: string;
}

export interface BrainResult extends CachedBrain {
  cached: boolean;
}

function brainCacheKey(documentId: string, tenantId?: string): string {
  const scope = tenantId?.trim() || 'global';
  return `brain:${scope}:${documentId.trim()}`;
}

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
 * Fetches the live "AI Brain" instructions from Google Docs API v1 with a 5-minute tenant-scoped Redis cache.
 */
export async function getAiBrain(
  documentId: string,
  options: { forceRefresh?: boolean; tenantId?: string } = {},
): Promise<BrainResult> {
  const docId = documentId.trim();
  if (!docId) {
    throw new GoogleConfigError('Google Doc Brain ID is not configured.', 400);
  }

  const key = brainCacheKey(docId, options.tenantId);
  const now = Date.now();

  if (!options.forceRefresh) {
    const existing = await cacheGetJson<CachedBrain>(key);
    if (existing && new Date(existing.expiresAt).getTime() > now) {
      return {
        ...existing,
        cached: true,
      };
    }
  }

  const docs = getDocsClient();
  let doc: docs_v1.Schema$Document;
  try {
    const response = await docs.documents.get({ documentId: docId });
    doc = response.data;
  } catch (err) {
    mapGoogleApiError(err, 'Google Doc AI Brain');
  }

  const lines = extractStructuralElements(doc.body?.content);
  const content = lines.join('\n').trim();
  const fetchedAt = new Date(now).toISOString();
  const expiresAt = new Date(now + BRAIN_CACHE_TTL_MS).toISOString();

  const record: CachedBrain = {
    documentId: docId,
    title: doc.title || 'AI Brain',
    content,
    fetchedAt,
    expiresAt,
  };

  if (content) {
    await cacheSetJson(key, record, BRAIN_CACHE_TTL_SECONDS);
  }

  return {
    ...record,
    cached: false,
  };
}

/**
 * Clears cached Google Doc AI Brain content for a tenant document.
 */
export async function invalidateBrainCache(
  documentId: string,
  tenantId?: string,
): Promise<void> {
  if (!documentId.trim()) return;
  await cacheDel(brainCacheKey(documentId, tenantId));
}

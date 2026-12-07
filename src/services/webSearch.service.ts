import env from '../config/env';
import logger from '../lib/logger';
import { optimizeIcon } from '../utils/icon';

const EXA_SEARCH_URL = 'https://api.exa.ai/search';
const REQUEST_TIMEOUT_MS = 15_000;

export interface WebSearchOptions {
  query: string;
  numResults?: number;
  type?: 'auto' | 'neural' | 'keyword' | 'fast';
  includeDomains?: string[];
  excludeDomains?: string[];
  startPublishedDate?: string;
  endPublishedDate?: string;
  timeoutMs?: number;
}

export interface WebSearchItem {
  id: string;
  title: string;
  url: string;
  content: string;
  score: number;
  publishedDate?: string;
  author?: string;
  highlights?: string[];
  icon?: string;
  iconWidth?: number;
  iconHeight?: number;
}

export interface WebSearchResponse {
  results: WebSearchItem[];
  error?: string;
}

interface ExaSearchResult {
  id?: string;
  title?: string | null;
  url: string;
  publishedDate?: string | null;
  author?: string | null;
  score?: number;
  text?: string;
  highlights?: string[];
  favicon?: string | null;
  image?: string | null;
}

interface ExaSearchApiResponse {
  results?: ExaSearchResult[];
}

export class WebSearchService {
  /**
   * Executes a live web search via Exa API and returns normalized results.
   */
  async search(options: WebSearchOptions): Promise<WebSearchResponse> {
    const apiKey = env.EXA_API_KEY?.trim();
    if (!apiKey) {
      return {
        results: [],
        error: 'EXA_API_KEY is not configured in the environment.',
      };
    }

    const {
      query,
      numResults = 10,
      type = 'auto',
      includeDomains,
      excludeDomains,
      startPublishedDate,
      endPublishedDate,
      timeoutMs = REQUEST_TIMEOUT_MS,
    } = options;

    const trimmedQuery = query.trim();
    if (!trimmedQuery) {
      return { results: [] };
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const body: Record<string, unknown> = {
        query: trimmedQuery,
        numResults: Math.min(100, Math.max(1, numResults)),
        type,
        contents: {
          text: { maxCharacters: 2000 },
          highlights: { numSentences: 3 },
        },
      };

      if (includeDomains && includeDomains.length > 0) {
        body.includeDomains = includeDomains;
      }
      if (excludeDomains && excludeDomains.length > 0) {
        body.excludeDomains = excludeDomains;
      }
      if (startPublishedDate) {
        body.startPublishedDate = startPublishedDate;
      }
      if (endPublishedDate) {
        body.endPublishedDate = endPublishedDate;
      }

      const response = await fetch(EXA_SEARCH_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!response.ok) {
        const errorText = await response.text().catch(() => '');
        const msg = `Exa search failed (${response.status}): ${errorText || response.statusText}`;
        logger.warn(`[WebSearchService] ${msg}`);
        return { results: [], error: msg };
      }

      const data = (await response.json()) as ExaSearchApiResponse;
      const rawResults = data.results ?? [];

      const results: WebSearchItem[] = rawResults.map((r, i) => {
        const content =
          r.text ||
          (Array.isArray(r.highlights) ? r.highlights.join(' ... ') : '') ||
          '';

        const optimizedIcon = optimizeIcon(r.favicon, r.url);

        return {
          id: r.id || r.url || `web-${i + 1}`,
          title: r.title ?? r.url,
          url: r.url,
          content,
          score: typeof r.score === 'number' ? Number(r.score.toFixed(4)) : 0,
          publishedDate: r.publishedDate ?? undefined,
          author: r.author ?? undefined,
          highlights: Array.isArray(r.highlights) ? r.highlights : undefined,
          ...(optimizedIcon ?? {}),
        };
      });

      return { results };
    } catch (err: any) {
      if (err?.name === 'AbortError') {
        const msg = `Exa search timed out after ${timeoutMs}ms.`;
        logger.warn(`[WebSearchService] ${msg}`);
        return { results: [], error: msg };
      }
      const msg = err?.message || 'Exa web search failed.';
      logger.warn(`[WebSearchService] ${msg}`);
      return { results: [], error: msg };
    } finally {
      clearTimeout(timeout);
    }
  }
}

export const webSearchService = new WebSearchService();
export default webSearchService;

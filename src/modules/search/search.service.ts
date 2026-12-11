import { Document } from '@langchain/core/documents';
import prisma from '../../lib/prisma';
import qdrantService, { QdrantService } from '../../services/qdrant.service';
import webSearchService, { WebSearchResponse, WebSearchService } from '../../services/webSearch.service';
import connectorSearchService, {
  ConnectorSearchError,
  ConnectorSearchService,
} from './connector-search.service';
import logger from '../../lib/logger';
import { sanitizeCollectionName } from '../../utils/hashing';
import { optimizeIcon } from '../../utils/icon';
import {
  SearchQueryInput,
  SearchResponseData,
  SearchResultItem,
  SearchSourceType,
} from '../../types';

export const DEFAULT_SCORE_THRESHOLD = 0.5;
export const DEFAULT_COMPANY_CANDIDATE_LIMIT = 100;
export const DEFAULT_CONNECTOR_CANDIDATE_LIMIT = 25;
export const DEFAULT_WEB_CANDIDATE_LIMIT = 100;
const ALL_SOURCES: SearchSourceType[] = ['company', 'connector', 'web'];

export class SearchService {
  constructor(
    private qdrant: QdrantService = qdrantService,
    private connectorSearch: ConnectorSearchService = connectorSearchService,
    private webSearch: WebSearchService = webSearchService,
  ) {}

  /**
   * Executes unified search across:
   *   1. Company data (Qdrant with workspace KnowledgeBase isolation)
   *   2. Connector data (connected workspace integrations)
   *   3. Web searched data (Exa)
   * Results are ordered strictly by priority (company -> connector -> web),
   * paginated, and returned with full source/pagination metadata.
   */
  async search(input: SearchQueryInput): Promise<SearchResponseData> {
    const startTime = Date.now();
    const trimmedQuery = input.query.trim();
    const page = Math.max(1, input.page || 1);
    const limit = Math.min(100, Math.max(1, input.limit || 10));
    const scoreThreshold = input.scoreThreshold ?? DEFAULT_SCORE_THRESHOLD;
    const sourcesQueried: SearchSourceType[] =
      input.sources && input.sources.length > 0 ? Array.from(new Set(input.sources)) : ALL_SOURCES;

    // Fetch a candidate pool independent of `page` (and scaled if page * limit exceeds defaults)
    // so `total`, `totalPages`, and deeper pages work consistently while returning `limit` items.
    const companyFetchK = Math.max(page * limit, DEFAULT_COMPANY_CANDIDATE_LIMIT);
    const connectorFetchK = Math.min(100, Math.max(page * limit, DEFAULT_CONNECTOR_CANDIDATE_LIMIT));
    const webFetchK = Math.min(100, Math.max(page * limit, DEFAULT_WEB_CANDIDATE_LIMIT));

    const shouldQueryCompany = sourcesQueried.includes('company');
    const shouldQueryConnector = sourcesQueried.includes('connector') && Boolean(input.workspaceId);
    const shouldQueryWeb = sourcesQueried.includes('web');

    logger.debug(
      `Executing unified search: query="${trimmedQuery}", sources=${sourcesQueried.join(',')}, workspaceId=${input.workspaceId || 'NONE'}, page=${page}, limit=${limit}`,
    );

    const [companyOutcome, connectorOutcome, webOutcome] = await Promise.allSettled([
      shouldQueryCompany ? this.searchCompanyData(input, trimmedQuery, companyFetchK, scoreThreshold) : Promise.resolve([]),
      shouldQueryConnector
        ? this.connectorSearch.search({
            query: trimmedQuery,
            workspaceId: input.workspaceId!,
            userId: input.userId,
            orgRole: input.orgRole,
            limitPerConnector: connectorFetchK,
            datasource: input.filters?.datasource,
            connectionIds: input.filters?.connectionIds,
          })
        : Promise.resolve({ results: [], totalCount: 0, connectorsQueried: [], errors: [] }),
      shouldQueryWeb
        ? this.webSearch.search({
            query: trimmedQuery,
            numResults: webFetchK,
          })
        : Promise.resolve({ results: [] } as WebSearchResponse),
    ]);

    const companyResults: SearchResultItem[] =
      companyOutcome.status === 'fulfilled' ? companyOutcome.value : [];
    if (companyOutcome.status === 'rejected') {
      logger.warn(`[SearchService] Company search failed: ${companyOutcome.reason?.message}`);
    }

    let connectorResults: SearchResultItem[] = [];
    let connectorTotal = 0;
    let connectorsQueried: string[] = [];
    let connectorErrors: ConnectorSearchError[] = [];
    if (connectorOutcome.status === 'fulfilled') {
      connectorResults = connectorOutcome.value.results;
      connectorTotal = Math.max(
        connectorResults.length,
        typeof connectorOutcome.value.totalCount === 'number'
          ? connectorOutcome.value.totalCount
          : 0,
      );
      connectorsQueried = connectorOutcome.value.connectorsQueried;
      connectorErrors = connectorOutcome.value.errors;
    } else {
      logger.warn(`[SearchService] Connector search failed: ${connectorOutcome.reason?.message}`);
    }

    let webResults: SearchResultItem[] = [];
    let webError: string | undefined;
    if (webOutcome.status === 'fulfilled') {
      webError = webOutcome.value.error;
      webResults = webOutcome.value.results.map((item) => {
        const optimizedIcon = optimizeIcon(item.icon, item.url);
        return {
          id: `web:${item.id}`,
          source: 'web' as const,
          priority: 3 as const,
          score: item.score,
          title: item.title,
          url: item.url,
          content: item.content,
          metadata: {
            source: 'web',
            provider: 'exa',
            url: item.url,
            title: item.title,
            publishedDate: item.publishedDate,
            author: item.author,
            ...(optimizedIcon ?? {}),
            ...(item.highlights ? { highlights: item.highlights } : {}),
          },
        };
      });
    } else {
      webError = webOutcome.reason?.message || 'Web search failed';
      logger.warn(`[SearchService] Web search failed: ${webError}`);
    }

    // Strict priority ordering: 1. company -> 2. connector -> 3. web
    const combinedResults: SearchResultItem[] = [
      ...companyResults,
      ...connectorResults,
      ...webResults,
    ];

    const companyTotal = companyResults.length;
    const webTotal = webResults.length;
    const total = companyTotal + connectorTotal + webTotal;
    const totalPages = total === 0 ? 0 : Math.ceil(total / limit);
    const startIndex = (page - 1) * limit;
    const results = combinedResults.slice(startIndex, startIndex + limit);

    return {
      query: trimmedQuery,
      total,
      page,
      limit,
      totalPages,
      results,
      metadata: {
        tookMs: Date.now() - startTime,
        sourcesQueried,
        sourceCounts: {
          company: companyTotal,
          connector: connectorTotal,
          web: webTotal,
        },
        connectorsQueried,
        ...(connectorErrors.length > 0 ? { connectorErrors } : {}),
        ...(webError ? { webError } : {}),
        ...(input.filters?.datasource ? { datasourceFilter: input.filters.datasource } : {}),
      },
    };
  }

  private async searchCompanyData(
    input: SearchQueryInput,
    trimmedQuery: string,
    fetchK: number,
    scoreThreshold: number,
  ): Promise<SearchResultItem[]> {
    const rawTarget = input.collectionName || input.crawlerName;
    const targetCollection = rawTarget ? sanitizeCollectionName(rawTarget) : undefined;

    let scoredDocs: [Document, number][];

    if (targetCollection) {
      if (!input.workspaceId) {
        return [];
      }
      const tenantFilter = {
        should: [
          { key: 'workspaceId', match: { value: input.workspaceId } },
          { key: 'scope', match: { value: 'PLATFORM' } },
        ],
      };
      scoredDocs = await this.qdrant.similaritySearchWithScore(
        trimmedQuery,
        fetchK,
        tenantFilter,
        targetCollection,
      );
    } else if (input.workspaceId) {
      // Enforce workspace isolation across both KnowledgeBases and unlinked workspace/platform Crawlers
      const kbFilter = input.filters?.knowledgeBaseIds;
      const [kbs, unlinkedCrawlers] = await Promise.all([
        prisma.knowledgeBase.findMany({
          where: {
            status: 'ACTIVE',
            ...(kbFilter && kbFilter.length > 0 ? { id: { in: kbFilter } } : {}),
            OR: [{ scope: 'WORKSPACE', workspaceId: input.workspaceId }, { scope: 'PLATFORM' }],
          },
        }),
        kbFilter && kbFilter.length > 0
          ? Promise.resolve([])
          : prisma.crawler.findMany({
              where: {
                enabled: true,
                knowledgeBaseId: null,
                OR: [{ scope: 'WORKSPACE', workspaceId: input.workspaceId }, { scope: 'PLATFORM' }],
              },
              select: { name: true },
            }),
      ]);

      const searchPromises: Promise<[Document, number][]>[] = [];

      if (kbs.length > 0) {
        const workspaceKbIds = kbs.filter((kb) => kb.scope === 'WORKSPACE').map((kb) => kb.id);
        const platformKbIds = kbs.filter((kb) => kb.scope === 'PLATFORM').map((kb) => kb.id);
        const kbCollections = [...new Set(kbs.map((kb) => kb.qdrantCollection))];

        const filter = this.qdrant.buildTenantFilter({
          workspaceId: input.workspaceId,
          workspaceKbIds,
          platformKbIds,
          metadataFilters: input.filters?.metadata,
        });

        searchPromises.push(
          this.qdrant.similaritySearchWithScoreAcrossCollections(
            trimmedQuery,
            fetchK,
            kbCollections,
            filter,
          ),
        );
      }

      if (unlinkedCrawlers.length > 0) {
        const crawlerCollections = [
          ...new Set(unlinkedCrawlers.map((c) => sanitizeCollectionName(c.name))),
        ];
        const crawlerTenantFilter = {
          should: [
            { key: 'workspaceId', match: { value: input.workspaceId } },
            { key: 'scope', match: { value: 'PLATFORM' } },
          ],
        };
        searchPromises.push(
          this.qdrant.similaritySearchWithScoreAcrossCollections(
            trimmedQuery,
            fetchK,
            crawlerCollections,
            crawlerTenantFilter,
          ),
        );
      }

      if (searchPromises.length === 0) {
        return [];
      }

      const batches = await Promise.all(searchPromises);
      const deduped = new Map<string, [Document, number]>();
      for (const batch of batches) {
        for (const entry of batch) {
          const id = String(entry[0].id || entry[0].pageContent.slice(0, 64));
          const existing = deduped.get(id);
          if (!existing || entry[1] > existing[1]) {
            deduped.set(id, entry);
          }
        }
      }

      scoredDocs = Array.from(deduped.values())
        .sort(([, a], [, b]) => b - a)
        .slice(0, fetchK);
    } else {
      // Fail closed: never search across all tenant collections without workspaceId
      return [];
    }

    return scoredDocs
      .filter(([, score]) => score >= scoreThreshold)
      .map(([doc, score]) => {
        const meta = ((doc.metadata as Record<string, any>) || {});
        const rawIcon = meta.icon || meta.favicon || meta.logo || undefined;
        const optimizedIcon = optimizeIcon(rawIcon, meta.url);
        return {
          id: String(doc.id || ''),
          source: 'company' as const,
          priority: 1 as const,
          score: Number(score.toFixed(4)),
          title: meta.title,
          url: meta.url,
          content: doc.pageContent,
          metadata: {
            ...meta,
            source: 'company',
            ...(optimizedIcon ?? {}),
          },
        };
      });
  }
}

export const searchService = new SearchService();
export default searchService;

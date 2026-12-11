import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Document } from '@langchain/core/documents';
import prisma from '../../src/lib/prisma';
import { SearchService, DEFAULT_SCORE_THRESHOLD } from '../../src/modules/search/search.service';
import { ConnectorSearchService } from '../../src/modules/search/connector-search.service';

describe('SearchService Unit Tests', () => {
  let searchService: SearchService;
  let mockQdrantService: any;
  let mockConnectorSearch: any;
  let mockWebSearch: any;

  beforeEach(() => {
    vi.restoreAllMocks();
    mockQdrantService = {
      similaritySearchWithScore: vi.fn(),
      similaritySearchWithScoreAcrossCollections: vi.fn(),
      buildTenantFilter: vi.fn().mockReturnValue({ must: [], should: [] }),
      ensureCollection: vi.fn(),
    };
    mockConnectorSearch = {
      search: vi.fn().mockResolvedValue({
        results: [],
        connectorsQueried: [],
        errors: [],
      }),
    };
    mockWebSearch = {
      search: vi.fn().mockResolvedValue({
        results: [],
      }),
    };
    searchService = new SearchService(
      mockQdrantService,
      mockConnectorSearch,
      mockWebSearch,
    );
  });

  describe('search', () => {
    const dummyDocs: [Document, number][] = [
      [
        new Document({
          id: 'point-1',
          pageContent: 'First chunk about crawlers',
          metadata: { crawlerId: 'crawler-1', url: 'https://example.com/1', title: 'Page 1' },
        }),
        0.92,
      ],
      [
        new Document({
          id: 'point-2',
          pageContent: 'Second chunk about vectors',
          metadata: { crawlerId: 'crawler-1', url: 'https://example.com/2', title: 'Page 2' },
        }),
        0.81,
      ],
      [
        new Document({
          id: 'point-3',
          pageContent: 'Third chunk with lower relevance below 0.5',
          metadata: { crawlerId: 'crawler-1', url: 'https://example.com/3', title: 'Page 3' },
        }),
        0.42,
      ],
    ];

    it('enforces default scoreThreshold of 0.5 and paginates results across collections', async () => {
      vi.spyOn(prisma.knowledgeBase, 'findMany').mockResolvedValue([]);
      vi.spyOn(prisma.crawler, 'findMany').mockResolvedValue([
        { name: 'Company Docs' } as any,
      ]);
      mockQdrantService.similaritySearchWithScoreAcrossCollections.mockResolvedValue(dummyDocs);

      const response = await searchService.search({
        query: 'crawlers and vectors',
        workspaceId: 'ws-1',
        limit: 10,
        page: 1,
      });

      expect(mockQdrantService.similaritySearchWithScoreAcrossCollections).toHaveBeenCalledWith(
        'crawlers and vectors',
        100,
        ['company_docs'],
        {
          should: [
            { key: 'workspaceId', match: { value: 'ws-1' } },
            { key: 'scope', match: { value: 'PLATFORM' } },
          ],
        },
      );
      expect(response.query).toBe('crawlers and vectors');
      expect(response.total).toBe(2);
      expect(response.totalPages).toBe(1);
      expect((response as any).hasNextPage).toBeUndefined();
      expect((response as any).hasPrevPage).toBeUndefined();
      expect(response.results).toHaveLength(2);
      expect(response.results.every((r) => r.score >= DEFAULT_SCORE_THRESHOLD)).toBe(true);
      expect(response.results[0]).toEqual({
        id: 'point-1',
        source: 'company',
        priority: 1,
        score: 0.92,
        title: 'Page 1',
        url: 'https://example.com/1',
        content: 'First chunk about crawlers',
        metadata: {
          crawlerId: 'crawler-1',
          url: 'https://example.com/1',
          title: 'Page 1',
          source: 'company',
          icon: 'https://www.google.com/s2/favicons?domain=example.com&sz=32',
          iconWidth: 32,
          iconHeight: 32,
        },
      });
      expect(response.results[1].id).toBe('point-2');
      expect(response.metadata.sourceCounts).toEqual({
        company: 2,
        connector: 0,
        web: 0,
      });
    });

    it('handles pagination slicing correctly for page 2', async () => {
      vi.spyOn(prisma.knowledgeBase, 'findMany').mockResolvedValue([]);
      vi.spyOn(prisma.crawler, 'findMany').mockResolvedValue([
        { name: 'Company Docs' } as any,
      ]);
      mockQdrantService.similaritySearchWithScoreAcrossCollections.mockResolvedValue(dummyDocs);

      const response = await searchService.search({
        query: 'crawlers',
        workspaceId: 'ws-1',
        limit: 1,
        page: 2,
      });

      expect(response.page).toBe(2);
      expect(response.limit).toBe(1);
      expect(response.total).toBe(2);
      expect(response.totalPages).toBe(2);
      expect(response.results).toHaveLength(1);
      expect(response.results[0].id).toBe('point-2');
    });

    it('handles empty results cleanly', async () => {
      mockQdrantService.similaritySearchWithScoreAcrossCollections.mockResolvedValue([]);

      const response = await searchService.search({
        query: 'unmatched query',
      });

      expect(response.total).toBe(0);
      expect(response.totalPages).toBe(0);
      expect(response.results).toEqual([]);
    });

    it('scopes search to sanitized crawlerName collection when provided', async () => {
      mockQdrantService.similaritySearchWithScore.mockResolvedValue(dummyDocs);

      const response = await searchService.search({
        query: 'crawlers',
        workspaceId: 'ws-1',
        crawlerName: 'My Docs Site!',
        limit: 5,
      });

      expect(mockQdrantService.similaritySearchWithScore).toHaveBeenCalledWith(
        'crawlers',
        100,
        {
          should: [
            { key: 'workspaceId', match: { value: 'ws-1' } },
            { key: 'scope', match: { value: 'PLATFORM' } },
          ],
        },
        'my_docs_site',
      );
      expect(response.total).toBe(2);
    });

    it('orders results by priority (company -> connector -> web) and paginates across tiers', async () => {
      vi.spyOn(prisma.knowledgeBase, 'findMany').mockResolvedValue([
        { id: 'kb-1', scope: 'WORKSPACE', workspaceId: 'ws-1', qdrantCollection: 'kb_ws_1', status: 'ACTIVE' } as any,
      ]);
      vi.spyOn(prisma.crawler, 'findMany').mockResolvedValue([]);
      mockQdrantService.similaritySearchWithScoreAcrossCollections.mockResolvedValue([
        [new Document({ id: 'comp-1', pageContent: 'Company doc', metadata: { title: 'Company 1' } }), 0.88],
      ]);
      mockConnectorSearch.search.mockResolvedValue({
        results: [
          {
            id: 'notion:page-1',
            source: 'connector',
            priority: 2,
            score: 1,
            title: 'Notion Spec',
            content: 'Notion Spec',
            metadata: { source: 'connector', datasource: 'notion', connectorKey: 'notion' },
          },
          {
            id: 'jira:PROJ-1',
            source: 'connector',
            priority: 2,
            score: 1,
            title: 'PROJ-1: Fix search',
            content: 'Fix search issue',
            metadata: { source: 'connector', datasource: 'jira', connectorKey: 'jira' },
          },
        ],
        connectorsQueried: ['notion', 'jira'],
        errors: [],
      });
      mockWebSearch.search.mockResolvedValue({
        results: [
          {
            id: 'https://exa.ai/result-1',
            title: 'Web Article',
            url: 'https://exa.ai/result-1',
            content: 'External web snippet',
            score: 0.95,
            publishedDate: '2026-01-01',
            icon: 'https://exa.ai/favicon.ico',
          },
        ],
      });

      const page1 = await searchService.search({
        query: 'search architecture',
        workspaceId: 'ws-1',
        limit: 2,
        page: 1,
      });

      expect(page1.total).toBe(4);
      expect(page1.totalPages).toBe(2);
      expect(page1.results.map((r) => r.source)).toEqual(['company', 'connector']);
      expect(page1.results[0].id).toBe('comp-1');
      expect(page1.results[1].id).toBe('notion:page-1');
      expect(page1.metadata.sourceCounts).toEqual({ company: 1, connector: 2, web: 1 });
      expect(page1.metadata.connectorsQueried).toEqual(['notion', 'jira']);

      const page2 = await searchService.search({
        query: 'search architecture',
        workspaceId: 'ws-1',
        limit: 2,
        page: 2,
      });

      expect(page2.results.map((r) => r.source)).toEqual(['connector', 'web']);
      expect(page2.results[0].id).toBe('jira:PROJ-1');
      expect(page2.results[1].id).toBe('web:https://exa.ai/result-1');
      expect(page2.results[1].metadata.provider).toBe('exa');
      expect(page2.results[1].metadata.icon).toBe('https://exa.ai/favicon.ico');
      expect(page2.results[1].metadata.iconWidth).toBe(32);
      expect(page2.results[1].metadata.iconHeight).toBe(32);
    });

    it('enforces workspace KnowledgeBase isolation and passes datasource filter to connector search', async () => {
      const kbSpy = vi.spyOn(prisma.knowledgeBase, 'findMany').mockResolvedValue([]);
      const crawlerSpy = vi.spyOn(prisma.crawler, 'findMany').mockResolvedValue([]);

      const response = await searchService.search({
        query: 'roadmap',
        workspaceId: 'ws-isolated',
        filters: { datasource: 'notion' },
      });

      expect(kbSpy).toHaveBeenCalled();
      expect(crawlerSpy).toHaveBeenCalled();
      expect(mockQdrantService.similaritySearchWithScoreAcrossCollections).not.toHaveBeenCalled();
      expect(mockConnectorSearch.search).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceId: 'ws-isolated',
          datasource: 'notion',
        }),
      );
      expect(response.metadata.datasourceFilter).toBe('notion');
    });

    it('searches unlinked workspace crawlers when no KnowledgeBase exists', async () => {
      vi.spyOn(prisma.knowledgeBase, 'findMany').mockResolvedValue([]);
      vi.spyOn(prisma.crawler, 'findMany').mockResolvedValue([
        { name: 'Company Docs' } as any,
      ]);
      mockQdrantService.similaritySearchWithScoreAcrossCollections.mockResolvedValue([
        [new Document({ id: 'crawl-1', pageContent: 'React is a UI library', metadata: { title: 'React Docs' } }), 0.87],
      ]);

      const response = await searchService.search({
        query: 'what is react?',
        workspaceId: 'ws-1',
      });

      expect(mockQdrantService.similaritySearchWithScoreAcrossCollections).toHaveBeenCalledWith(
        'what is react?',
        100,
        ['company_docs'],
        {
          should: [
            { key: 'workspaceId', match: { value: 'ws-1' } },
            { key: 'scope', match: { value: 'PLATFORM' } },
          ],
        },
      );
      expect(response.results).toHaveLength(1);
      expect(response.results[0].source).toBe('company');
      expect(response.results[0].priority).toBe(1);
      expect(response.metadata.sourceCounts.company).toBe(1);
    });
  });
});

describe('ConnectorSearchService Unit Tests', () => {
  it('queries CONNECTED connectors, filters by datasource, and handles partial failures', async () => {
    vi.restoreAllMocks();
    const mockEngine: any = {
      executeTool: vi.fn().mockImplementation(async ({ connectionId, toolName }) => {
        if (connectionId === 'conn-notion' && toolName === 'search') {
          return {
            success: true,
            durationMs: 12,
            data: {
              results: [
                {
                  id: 'n-1',
                  object: 'page',
                  url: 'https://notion.so/n-1',
                  properties: { Name: { type: 'title', title: [{ plain_text: 'Q4 Plan' }] } },
                },
              ],
            },
          };
        }
        return { success: false, error: 'Rate limit exceeded', durationMs: 5 };
      }),
    };

    vi.spyOn(prisma.connectorConnection, 'findMany').mockResolvedValue([
      {
        id: 'conn-notion',
        name: 'Team Notion',
        connectorDefinition: { key: 'notion' },
        tools: [],
      },
      {
        id: 'conn-jira',
        name: 'Team Jira',
        connectorDefinition: { key: 'jira' },
        tools: [],
      },
    ] as any);

    const svc = new ConnectorSearchService(mockEngine);

    // Filter to notion only
    const notionOnly = await svc.search({
      query: 'Q4',
      workspaceId: 'ws-1',
      datasource: 'notion',
    });

    expect(notionOnly.connectorsQueried).toEqual(['notion']);
    expect(notionOnly.results).toHaveLength(1);
    expect(notionOnly.results[0].title).toBe('Q4 Plan');
    expect(notionOnly.errors).toEqual([]);

    // Query all connectors -> jira fails gracefully while notion succeeds
    const allRes = await svc.search({
      query: 'Q4',
      workspaceId: 'ws-1',
    });

    expect(allRes.connectorsQueried).toEqual(['notion', 'jira']);
    expect(allRes.results).toHaveLength(1);
    expect(allRes.totalCount).toBe(1);
    expect(allRes.errors).toHaveLength(1);
    expect(allRes.errors[0].connectorKey).toBe('jira');
  });

  it('caps webSearch at 100 results and computes total using connector totalCount while returning only limit items', async () => {
    vi.restoreAllMocks();
    vi.spyOn(prisma.knowledgeBase, 'findMany').mockResolvedValue([]);
    vi.spyOn(prisma.crawler, 'findMany').mockResolvedValue([]);
    const mockQdrant: any = {
      similaritySearchWithScore: vi.fn(),
      similaritySearchWithScoreAcrossCollections: vi.fn().mockResolvedValue([]),
      buildTenantFilter: vi.fn().mockReturnValue({ must: [], should: [] }),
    };
    const mockConnSearch: any = {
      search: vi.fn().mockResolvedValue({
        results: Array.from({ length: 5 }, (_, i) => ({
          id: `jira:PROJ-${i + 1}`,
          source: 'connector' as const,
          priority: 2 as const,
          score: 1,
          title: `PROJ-${i + 1}`,
          content: `Issue ${i + 1}`,
          metadata: { source: 'connector', datasource: 'jira' },
        })),
        totalCount: 42,
        connectorsQueried: ['jira'],
        errors: [],
      }),
    };
    const mockWeb: any = {
      search: vi.fn().mockResolvedValue({
        results: Array.from({ length: 15 }, (_, i) => ({
          id: `https://example.com/${i + 1}`,
          title: `Web ${i + 1}`,
          url: `https://example.com/${i + 1}`,
          content: `Web content ${i + 1}`,
          score: 0.9,
        })),
      }),
    };

    const svc = new SearchService(mockQdrant, mockConnSearch, mockWeb);
    const response = await svc.search({
      query: 'react',
      workspaceId: 'ws-1',
      limit: 10,
      page: 1,
    });

    expect(mockWeb.search).toHaveBeenCalledWith(
      expect.objectContaining({ numResults: 100 }),
    );
    expect(response.results).toHaveLength(10);
    // 0 company + 42 connector (reported total) + 15 web = 57 total -> 6 pages of 10
    expect(response.total).toBe(57);
    expect(response.totalPages).toBe(6);
    expect(response.metadata.sourceCounts).toEqual({
      company: 0,
      connector: 42,
      web: 15,
    });
  });

  it('optimizes GitHub avatar URLs and Google s2 favicons to 32x32', async () => {
    const { optimizeIcon } = await import('../../src/utils/icon');

    expect(optimizeIcon('https://avatars.githubusercontent.com/u/12345?v=4')).toEqual({
      icon: 'https://avatars.githubusercontent.com/u/12345?v=4&s=32',
      iconWidth: 32,
      iconHeight: 32,
    });

    expect(optimizeIcon(undefined, 'https://reactjs.org/docs')).toEqual({
      icon: 'https://www.google.com/s2/favicons?domain=reactjs.org&sz=32',
      iconWidth: 32,
      iconHeight: 32,
    });

    expect(optimizeIcon('🚀')).toEqual({
      icon: '🚀',
      iconWidth: 32,
      iconHeight: 32,
    });
  });

  it('searches google-workspace across Gmail, Drive, and Calendar and supports gmail datasource alias', async () => {
    vi.restoreAllMocks();
    const mockEngine: any = {
      executeTool: vi.fn().mockImplementation(async ({ toolName }) => {
        if (toolName === 'list_messages') {
          return {
            success: true,
            durationMs: 10,
            data: {
              resultSizeEstimate: 1,
              messages: [
                {
                  id: 'msg-1',
                  threadId: 'thr-1',
                  subject: 'JD For React+Next.Js Role',
                  snippet: 'Job description attached',
                  from: 'hr@company.com',
                },
              ],
            },
          };
        }
        if (toolName === 'list_drive_files') {
          return {
            success: true,
            durationMs: 10,
            data: {
              files: [
                {
                  id: 'file-1',
                  name: 'JD For React+Next.Js Role.pdf',
                  mimeType: 'application/pdf',
                  webViewLink: 'https://drive.google.com/file/d/file-1',
                },
              ],
            },
          };
        }
        if (toolName === 'list_calendar_events') {
          return {
            success: true,
            durationMs: 10,
            data: {
              items: [
                {
                  id: 'ev-1',
                  summary: 'Interview: JD For React+Next.Js Role',
                  htmlLink: 'https://calendar.google.com/event?eid=ev-1',
                },
              ],
            },
          };
        }
        return { success: false, error: 'Unexpected tool', durationMs: 1 };
      }),
    };

    vi.spyOn(prisma.connectorConnection, 'findMany').mockResolvedValue([
      {
        id: 'conn-gw',
        name: 'Google Workspace',
        connectorDefinition: { key: 'google-workspace', iconUrl: null },
        tools: [],
      },
    ] as any);

    const svc = new ConnectorSearchService(mockEngine);
    const res = await svc.search({
      query: 'JD For React+Next.Js Role',
      workspaceId: 'ws-1',
      datasource: 'gmail',
    });

    expect(res.connectorsQueried).toEqual(['google-workspace']);
    expect(res.results).toHaveLength(3);
    expect(res.results.map((r) => r.metadata.product)).toEqual([
      'gmail',
      'google-drive',
      'google-calendar',
    ]);
    expect(res.results[0].title).toBe('JD For React+Next.Js Role');
  });
});

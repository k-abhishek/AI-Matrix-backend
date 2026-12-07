import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { FastifyInstance } from 'fastify';
import { Document } from '@langchain/core/documents';
import buildApp from '../../src/app';
import prisma from '../../src/lib/prisma';
import qdrantService from '../../src/services/qdrant.service';
import webSearchService from '../../src/services/webSearch.service';

describe('Fastify Search API Endpoints', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildApp();
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('POST /api/search rejects empty query with 400 Bad Request', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/search',
      headers: {
        'x-test-bypass': 'true',
      },
      payload: {
        query: '   ',
      },
    });

    expect(response.statusCode).toBe(400);
    const json = response.json();
    expect(json.success).toBe(false);
    expect(json.message).toBe('Validation failed');
    expect(json.errors).toBeDefined();
  });

  it('POST /api/search rejects queries longer than 500 characters', async () => {
    const longQuery = 'a'.repeat(501);
    const response = await app.inject({
      method: 'POST',
      url: '/api/search',
      payload: {
        query: longQuery,
      },
    });

    expect(response.statusCode).toBe(400);
    const json = response.json();
    expect(json.success).toBe(false);
  });

  it('POST /api/search enforces KB isolation, filters out matches below 0.5, and returns priority-ordered results with metadata', async () => {
    const dummyDocs: [Document, number][] = [
      [
        new Document({
          id: 'point-abc-123',
          pageContent: 'Fastify documentation on plugins',
          metadata: {
            crawlerId: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
            url: 'https://fastify.dev/docs/latest/Reference/Plugins',
            title: 'Plugins Guide',
            chunkIndex: 0,
          },
        }),
        0.895,
      ],
      [
        new Document({
          id: 'point-low-score',
          pageContent: 'Barely relevant content',
          metadata: {
            title: 'Irrelevant',
          },
        }),
        0.31,
      ],
    ];

    vi.spyOn(prisma.knowledgeBase, 'findMany').mockResolvedValue([
      {
        id: 'kb-test-1',
        scope: 'WORKSPACE',
        workspaceId: 'test_user_id',
        qdrantCollection: 'kb_test',
        status: 'ACTIVE',
      } as any,
    ]);
    vi.spyOn(prisma.crawler, 'findMany').mockResolvedValue([]);
    vi.spyOn(prisma.connectorConnection, 'findMany').mockResolvedValue([]);
    vi.spyOn(qdrantService, 'similaritySearchWithScoreAcrossCollections').mockResolvedValue(dummyDocs);
    vi.spyOn(webSearchService, 'search').mockResolvedValue({
      results: [
        {
          id: 'https://fastify.dev/web',
          title: 'Fastify Web Result',
          url: 'https://fastify.dev/web',
          content: 'Live web result for Fastify',
          score: 0.91,
          icon: 'https://fastify.dev/favicon.ico',
        },
      ],
    });

    const response = await app.inject({
      method: 'POST',
      url: '/api/search',
      headers: {
        'x-test-bypass': 'true',
      },
      payload: {
        query: 'fastify plugins',
        limit: 5,
        page: 1,
      },
    });

    expect(response.statusCode).toBe(200);
    const json = response.json();
    expect(json.success).toBe(true);
    expect(json.data.query).toBe('fastify plugins');
    // 1 company result (point-low-score filtered out) + 1 web result
    expect(json.data.total).toBe(2);
    expect(json.data.totalPages).toBe(1);
    expect(json.data.hasNextPage).toBeUndefined();
    expect(json.data.hasPrevPage).toBeUndefined();
    expect(json.data.results).toHaveLength(2);

    // Priority 1: company
    expect(json.data.results[0].id).toBe('point-abc-123');
    expect(json.data.results[0].source).toBe('company');
    expect(json.data.results[0].priority).toBe(1);
    expect(json.data.results[0].score).toBe(0.895);
    expect(json.data.results[0].content).toBe('Fastify documentation on plugins');
    expect(json.data.results[0].metadata.title).toBe('Plugins Guide');

    // Priority 3: web
    expect(json.data.results[1].source).toBe('web');
    expect(json.data.results[1].priority).toBe(3);
    expect(json.data.results[1].metadata.icon).toBe('https://fastify.dev/favicon.ico');

    // Response metadata
    expect(json.data.metadata.sourceCounts).toEqual({
      company: 1,
      connector: 0,
      web: 1,
    });
    expect(json.data.metadata.sourcesQueried).toEqual(['company', 'connector', 'web']);
    expect(typeof json.data.metadata.tookMs).toBe('number');
  });
});

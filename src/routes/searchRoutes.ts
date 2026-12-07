import { FastifyPluginAsync } from 'fastify';
import searchController from '../modules/search/search.controller';
import { requireAuth } from '../middleware/auth';

/**
 * Fastify routes plugin for Unified Search.
 *
 * Base Prefix: /api/search
 *
 * Responsibilities:
 * - Priority-ordered unified search across:
 *   1. Company data (workspace-isolated KnowledgeBases in Qdrant)
 *   2. Connector data (connected workspace integrations)
 *   3. Web searched data (Exa)
 * - Unified pagination and source metadata.
 */
const searchRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.addHook('preHandler', requireAuth);
  /**
   * POST /api/search
   * Execute a unified search across company, connector, and web sources via JSON payload.
   */
  fastify.post(
    '/',
    {
      schema: {
        description:
          'Perform unified search across company data (priority 1), connected connectors (priority 2), and live web search (priority 3) with pagination and metadata',
        tags: ['Search'],
        summary: 'Unified search',
        body: {
          type: 'object',
          required: ['query'],
          properties: {
            query: {
              type: 'string',
              description: 'Natural language search query',
              minLength: 1,
              maxLength: 500,
            },
            limit: {
              type: 'integer',
              description: 'Number of results to return per page (1-100)',
              default: 10,
              minimum: 1,
              maximum: 100,
            },
            page: {
              type: 'integer',
              description: 'Page number for pagination',
              default: 1,
              minimum: 1,
            },
            collectionName: {
              type: 'string',
              description: 'Optional Qdrant collection name to scope company search to',
            },
            crawlerName: {
              type: 'string',
              description: 'Optional crawler name to scope company search to',
            },
            sources: {
              type: 'array',
              items: { type: 'string', enum: ['company', 'connector', 'web'] },
              description: 'Optional list of sources to query (defaults to all)',
            },
            filters: {
              type: 'object',
              description: 'Optional filters to isolate datasources, connections, or knowledge bases',
              properties: {
                datasource: {
                  oneOf: [
                    { type: 'string' },
                    { type: 'array', items: { type: 'string' } },
                  ],
                  description: 'Filter connector search by connector key, name, or connection ID (e.g. "notion" or ["notion", "jira"])',
                },
                connectionIds: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'Restrict connector search to specific connection IDs',
                },
                knowledgeBaseIds: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'Restrict company search to specific KnowledgeBase IDs',
                },
                metadata: {
                  type: 'object',
                  additionalProperties: true,
                  description: 'Additional Qdrant payload metadata filters',
                },
              },
            },
          },
        },
        response: {
          200: {
            description: 'Unified search query results with pagination and metadata',
            type: 'object',
            properties: {
              success: { type: 'boolean', example: true },
              data: {
                type: 'object',
                properties: {
                  query: { type: 'string' },
                  total: { type: 'integer' },
                  page: { type: 'integer' },
                  limit: { type: 'integer' },
                  totalPages: { type: 'integer' },
                  results: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        id: { type: 'string' },
                        source: { type: 'string', enum: ['company', 'connector', 'web'] },
                        priority: { type: 'integer', enum: [1, 2, 3] },
                        score: { type: 'number' },
                        title: { type: 'string' },
                        url: { type: 'string' },
                        content: { type: 'string' },
                        metadata: {
                          type: 'object',
                          additionalProperties: true,
                        },
                      },
                    },
                  },
                  metadata: {
                    type: 'object',
                    properties: {
                      tookMs: { type: 'integer' },
                      sourcesQueried: {
                        type: 'array',
                        items: { type: 'string' },
                      },
                      sourceCounts: {
                        type: 'object',
                        properties: {
                          company: { type: 'integer' },
                          connector: { type: 'integer' },
                          web: { type: 'integer' },
                        },
                      },
                      connectorsQueried: {
                        type: 'array',
                        items: { type: 'string' },
                      },
                      connectorErrors: {
                        type: 'array',
                        items: {
                          type: 'object',
                          properties: {
                            connectionId: { type: 'string' },
                            connectorKey: { type: 'string' },
                            toolName: { type: 'string' },
                            error: { type: 'string' },
                          },
                        },
                      },
                      webError: { type: 'string' },
                      datasourceFilter: {
                        oneOf: [
                          { type: 'string' },
                          { type: 'array', items: { type: 'string' } },
                        ],
                      },
                    },
                    additionalProperties: true,
                  },
                },
              },
            },
          },
          400: {
            description: 'Invalid search parameters or validation error',
            type: 'object',
            properties: {
              success: { type: 'boolean', example: false },
              message: { type: 'string' },
              errors: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    field: { type: 'string' },
                    message: { type: 'string' },
                  },
                },
              },
            },
          },
          500: {
            description: 'Internal server or vector store error',
            type: 'object',
            properties: {
              success: { type: 'boolean', example: false },
              message: { type: 'string' },
            },
          },
        },
      },
    },
    (req, reply) => searchController.search(req, reply),
  );
};

export default searchRoutes;

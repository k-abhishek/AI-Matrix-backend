import { FastifyPluginAsync } from 'fastify';
import knowledgeController from '../modules/knowledge/knowledge.controller';
import { requireAuth } from '../middleware/auth';

const knowledgeRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.addHook('preHandler', requireAuth);

  fastify.post(
    '/',
    { schema: { tags: ['Knowledge Bases'], summary: 'Create a workspace knowledge base' } },
    knowledgeController.create.bind(knowledgeController)
  );

  fastify.get(
    '/',
    { schema: { tags: ['Knowledge Bases'], summary: 'List accessible knowledge bases' } },
    knowledgeController.list.bind(knowledgeController)
  );

  fastify.get(
    '/:kbId',
    { schema: { tags: ['Knowledge Bases'], summary: 'Get knowledge base details' } },
    knowledgeController.getById.bind(knowledgeController)
  );

  fastify.patch(
    '/:kbId',
    { schema: { tags: ['Knowledge Bases'], summary: 'Update knowledge base' } },
    knowledgeController.update.bind(knowledgeController)
  );

  fastify.post(
    '/:kbId/archive',
    { schema: { tags: ['Knowledge Bases'], summary: 'Archive knowledge base' } },
    knowledgeController.archive.bind(knowledgeController)
  );

  fastify.delete(
    '/:kbId',
    { schema: { tags: ['Knowledge Bases'], summary: 'Delete knowledge base' } },
    knowledgeController.delete.bind(knowledgeController)
  );

  fastify.get(
    '/:kbId/members',
    { schema: { tags: ['Knowledge Bases'], summary: 'List knowledge base members' } },
    knowledgeController.listMembers.bind(knowledgeController)
  );

  fastify.post(
    '/:kbId/members',
    { schema: { tags: ['Knowledge Bases'], summary: 'Grant or update knowledge base membership' } },
    knowledgeController.grantMember.bind(knowledgeController)
  );

  fastify.delete(
    '/:kbId/members/:userId',
    { schema: { tags: ['Knowledge Bases'], summary: 'Revoke knowledge base membership' } },
    knowledgeController.revokeMember.bind(knowledgeController)
  );

  fastify.get(
    '/:kbId/documents',
    { schema: { tags: ['Knowledge Bases'], summary: 'List documents in a knowledge base' } },
    knowledgeController.listDocuments.bind(knowledgeController)
  );

  fastify.post(
    '/:kbId/documents',
    { schema: { tags: ['Knowledge Bases'], summary: 'Ingest a text/markdown/html document into a knowledge base' } },
    knowledgeController.ingestText.bind(knowledgeController)
  );

  fastify.post(
    '/:kbId/documents/upload',
    { schema: { tags: ['Knowledge Bases'], summary: 'Upload and ingest a binary document into a knowledge base' } },
    knowledgeController.ingestFile.bind(knowledgeController)
  );

  fastify.get(
    '/:kbId/documents/:docId/versions',
    { schema: { tags: ['Knowledge Bases'], summary: 'List immutable versions of a document' } },
    knowledgeController.listDocumentVersions.bind(knowledgeController)
  );

  fastify.delete(
    '/:kbId/documents/:docId',
    { schema: { tags: ['Knowledge Bases'], summary: 'Delete a document and schedule async vector cleanup' } },
    knowledgeController.deleteDocument.bind(knowledgeController)
  );

  fastify.post(
    '/:kbId/documents/:docId/reprocess',
    { schema: { tags: ['Knowledge Bases'], summary: 'Reprocess and reindex the latest document version' } },
    knowledgeController.reprocessDocument.bind(knowledgeController)
  );

  fastify.post(
    '/crawl',
    { schema: { tags: ['Knowledge Bases'], summary: 'Create a knowledge base backed by a website crawler (sitemapUrl or sitemapXml)' } },
    knowledgeController.createWithCrawler.bind(knowledgeController)
  );

  fastify.post(
    '/:kbId/crawl/start',
    { schema: { tags: ['Knowledge Bases'], summary: 'Start or trigger a full crawl for a knowledge base' } },
    knowledgeController.startKbCrawl.bind(knowledgeController)
  );

  fastify.post(
    '/:kbId/crawl/cancel',
    { schema: { tags: ['Knowledge Bases'], summary: 'Cancel an active crawl for a knowledge base' } },
    knowledgeController.cancelKbCrawl.bind(knowledgeController)
  );

  fastify.get(
    '/:kbId/crawl/runs',
    { schema: { tags: ['Knowledge Bases'], summary: 'List crawl runs and metrics for a knowledge base' } },
    knowledgeController.listKbCrawlRuns.bind(knowledgeController)
  );

  fastify.post(
    '/:kbId/reindex',
    { schema: { tags: ['Knowledge Bases'], summary: 'Rebuild Qdrant vectors for all active documents in a KB' } },
    knowledgeController.reindexKnowledgeBase.bind(knowledgeController)
  );

  fastify.get(
    '/:kbId/indexing-health',
    { schema: { tags: ['Knowledge Bases'], summary: 'Inspect outbox queue and PG-Qdrant reconciliation health' } },
    knowledgeController.getIndexingHealth.bind(knowledgeController)
  );

  fastify.post(
    '/:kbId/test-retrieval',
    { schema: { tags: ['Knowledge Bases'], summary: 'Test tenant-isolated retrieval on a knowledge base' } },
    knowledgeController.testRetrieval.bind(knowledgeController)
  );
};

export default knowledgeRoutes;

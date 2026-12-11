import { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { getWorkspaceContext } from '../../middleware/auth';
import knowledgeBaseService from './knowledge-base.service';
import knowledgeIngestionService from './knowledge-ingestion.service';
import indexOutboxWorker from './index-outbox.worker';
import qdrantCollectionRegistry from './qdrant-collection-registry.service';
import crawlerService from '../crawlers/crawler.service';
import prisma from '../../lib/prisma';
import crypto from 'crypto';
import { BadRequestError, ForbiddenError, NotFoundError } from '../../lib/errors';

const createKbSchema = z.object({
  name: z.string().min(1).max(120),
  description: z.string().max(1000).optional(),
  scope: z.enum(['WORKSPACE', 'USER']).optional(),
  embeddingModel: z.string().max(100).optional(),
  vectorDimension: z.number().int().positive().optional(),
  vectorDistance: z.enum(['Cosine', 'Euclid', 'Dot']).optional(),
  retrievalDefaults: z
    .object({
      topK: z.number().int().min(1).max(20).optional(),
      scoreThreshold: z.number().min(0).max(1).optional(),
      hybridWeight: z.number().min(0).max(1).optional(),
      enableRerank: z.boolean().optional(),
    })
    .optional(),
});

const updateKbSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  description: z.string().max(1000).nullable().optional(),
  status: z.enum(['ACTIVE', 'ARCHIVED']).optional(),
  retrievalDefaults: z.record(z.string(), z.any()).optional(),
});

const grantMemberSchema = z.object({
  userId: z.string().min(1),
  role: z.enum(['OWNER', 'ADMIN', 'EDITOR', 'VIEWER']),
});

const createKbCrawlSchema = z
  .object({
    name: z.string().min(1).max(120),
    description: z.string().max(1000).optional(),
    sitemapUrl: z.string().url().optional(),
    sitemapXml: z.string().min(1).optional(),
    baseUrl: z.string().url().optional(),
    allowedHosts: z.array(z.string()).optional(),
    includePatterns: z.array(z.string()).optional(),
    excludePatterns: z.array(z.string()).optional(),
    maxPages: z.number().int().positive().max(10000).optional(),
    maxConcurrency: z.number().int().min(1).max(10).optional(),
    requestTimeoutMs: z.number().int().min(1000).max(60000).optional(),
    requestDelayMs: z.number().int().min(0).max(10000).optional(),
    autoStart: z.boolean().optional().default(false),
  })
  .refine((d) => Boolean(d.sitemapUrl || d.sitemapXml?.trim()), {
    message: 'Either sitemapUrl or sitemapXml must be provided',
  });

const ingestFileSchema = z.object({
  title: z.string().min(1).max(255),
  fileName: z.string().min(1).max(255),
  mimeType: z.string().min(1).max(150),
  contentBase64: z.string().min(1),
  uri: z.string().optional(),
  metadata: z.record(z.string(), z.any()).optional(),
  idempotencyKey: z.string().max(255).optional(),
});

const ingestTextSchema = z.object({
  title: z.string().min(1).max(255),
  content: z.string().min(1),
  uri: z.string().optional(),
  mimeType: z.string().optional(),
  fileName: z.string().optional(),
  metadata: z.record(z.string(), z.any()).optional(),
  idempotencyKey: z.string().max(255).optional(),
});

const testRetrievalSchema = z.object({
  query: z.string().min(1).max(500),
  topK: z.number().int().min(1).max(20).optional(),
  scoreThreshold: z.number().min(0).max(1).optional(),
  metadataFilters: z.record(z.string(), z.any()).optional(),
});

const attachKbSchema = z.object({
  knowledgeBaseId: z.string().min(1),
  retrievalConfig: z.record(z.string(), z.any()).optional(),
  isEnabled: z.boolean().optional(),
});

export class KnowledgeController {
  async create(req: FastifyRequest, reply: FastifyReply) {
    const body = createKbSchema.parse(req.body);
    const ctx = getWorkspaceContext(req);
    const kb = await knowledgeBaseService.createKnowledgeBase(ctx, body);
    return reply.status(201).send({ success: true, data: kb });
  }

  async list(req: FastifyRequest, reply: FastifyReply) {
    const ctx = getWorkspaceContext(req);
    const includeArchived = (req.query as any)?.includeArchived === 'true';
    const kbs = await knowledgeBaseService.listKnowledgeBases(ctx, includeArchived);
    return reply.status(200).send({ success: true, data: kbs });
  }

  async getById(req: FastifyRequest<{ Params: { kbId: string } }>, reply: FastifyReply) {
    const ctx = getWorkspaceContext(req);
    const kb = await knowledgeBaseService.getKnowledgeBaseById(ctx, req.params.kbId);
    return reply.status(200).send({ success: true, data: kb });
  }

  async update(req: FastifyRequest<{ Params: { kbId: string } }>, reply: FastifyReply) {
    const body = updateKbSchema.parse(req.body);
    const ctx = getWorkspaceContext(req);
    const kb = await knowledgeBaseService.updateKnowledgeBase(ctx, req.params.kbId, body);
    return reply.status(200).send({ success: true, data: kb });
  }

  async archive(req: FastifyRequest<{ Params: { kbId: string } }>, reply: FastifyReply) {
    const ctx = getWorkspaceContext(req);
    const kb = await knowledgeBaseService.archiveKnowledgeBase(ctx, req.params.kbId);
    return reply.status(200).send({ success: true, data: kb });
  }

  async delete(req: FastifyRequest<{ Params: { kbId: string } }>, reply: FastifyReply) {
    const ctx = getWorkspaceContext(req);
    const kb = await knowledgeBaseService.deleteKnowledgeBase(ctx, req.params.kbId);
    return reply.status(200).send({ success: true, data: kb });
  }

  async listMembers(req: FastifyRequest<{ Params: { kbId: string } }>, reply: FastifyReply) {
    const ctx = getWorkspaceContext(req);
    const members = await knowledgeBaseService.listMembers(ctx, req.params.kbId);
    return reply.status(200).send({ success: true, data: members });
  }

  async grantMember(req: FastifyRequest<{ Params: { kbId: string } }>, reply: FastifyReply) {
    const body = grantMemberSchema.parse(req.body);
    const ctx = getWorkspaceContext(req);
    const member = await knowledgeBaseService.grantMemberAccess(
      ctx,
      req.params.kbId,
      body.userId,
      body.role
    );
    return reply.status(200).send({ success: true, data: member });
  }

  async revokeMember(
    req: FastifyRequest<{ Params: { kbId: string; userId: string } }>,
    reply: FastifyReply
  ) {
    const ctx = getWorkspaceContext(req);
    await knowledgeBaseService.revokeMemberAccess(ctx, req.params.kbId, req.params.userId);
    return reply.status(200).send({ success: true, message: 'Member access revoked' });
  }

  async ingestText(req: FastifyRequest<{ Params: { kbId: string } }>, reply: FastifyReply) {
    const body = ingestTextSchema.parse(req.body);
    const ctx = getWorkspaceContext(req);
    const result = await knowledgeIngestionService.ingestDocument(ctx, {
      knowledgeBaseId: req.params.kbId,
      title: body.title,
      text: body.content,
      uri: body.uri,
      mimeType: body.mimeType || 'text/plain',
      fileName: body.fileName,
      metadata: body.metadata,
      idempotencyKey: body.idempotencyKey,
    });
    return reply.status(result.deduplicated ? 200 : 201).send({ success: true, data: result });
  }

  async ingestFile(req: FastifyRequest<{ Params: { kbId: string } }>, reply: FastifyReply) {
    const body = ingestFileSchema.parse(req.body);
    const ctx = getWorkspaceContext(req);
    const buffer = Buffer.from(body.contentBase64, 'base64');
    const result = await knowledgeIngestionService.ingestDocument(ctx, {
      knowledgeBaseId: req.params.kbId,
      sourceType: 'FILE',
      title: body.title,
      fileName: body.fileName,
      mimeType: body.mimeType,
      buffer,
      uri: body.uri,
      metadata: body.metadata,
      idempotencyKey: body.idempotencyKey,
    });
    return reply.status(result.deduplicated ? 200 : 201).send({ success: true, data: result });
  }

  async listDocuments(req: FastifyRequest<{ Params: { kbId: string } }>, reply: FastifyReply) {
    const ctx = getWorkspaceContext(req);
    await knowledgeBaseService.getKnowledgeBaseById(ctx, req.params.kbId);
    const docs = await prisma.knowledgeDocument.findMany({
      where: { knowledgeBaseId: req.params.kbId, deletedAt: null },
      include: {
        versions: { orderBy: { versionNumber: 'desc' }, take: 1 },
      },
      orderBy: { updatedAt: 'desc' },
    });
    return reply.status(200).send({ success: true, data: docs });
  }

  async listDocumentVersions(
    req: FastifyRequest<{ Params: { kbId: string; docId: string } }>,
    reply: FastifyReply
  ) {
    const ctx = getWorkspaceContext(req);
    await knowledgeBaseService.getKnowledgeBaseById(ctx, req.params.kbId);
    const versions = await prisma.documentVersion.findMany({
      where: { knowledgeBaseId: req.params.kbId, documentId: req.params.docId },
      orderBy: { versionNumber: 'desc' },
      select: {
        id: true,
        documentId: true,
        versionNumber: true,
        status: true,
        contentHash: true,
        fileHash: true,
        mimeType: true,
        fileSizeBytes: true,
        chunkCount: true,
        embeddingModel: true,
        vectorDimension: true,
        indexingGeneration: true,
        errorMessage: true,
        readyAt: true,
        createdAt: true,
      },
    });
    return reply.status(200).send({ success: true, data: versions });
  }

  async deleteDocument(
    req: FastifyRequest<{ Params: { kbId: string; docId: string } }>,
    reply: FastifyReply
  ) {
    const ctx = getWorkspaceContext(req);
    const kb = await knowledgeBaseService.getKnowledgeBaseById(ctx, req.params.kbId);
    const perm = await knowledgeBaseService.resolveUserPermission(ctx, kb);
    if (!perm.canWrite) {
      throw new ForbiddenError('Write permission is required to delete documents');
    }

    const doc = await prisma.knowledgeDocument.findFirst({
      where: { id: req.params.docId, knowledgeBaseId: kb.id, deletedAt: null },
    });
    if (!doc) {
      throw new NotFoundError(`Document '${req.params.docId}' not found`);
    }

    const spec = qdrantCollectionRegistry.resolveForKnowledgeBase(kb);
    await prisma.$transaction(async (tx) => {
      await tx.knowledgeDocument.update({
        where: { id: doc.id },
        data: { status: 'DELETED', deletedAt: new Date() },
      });
      await tx.documentVersion.updateMany({
        where: { documentId: doc.id, status: { not: 'DELETED' } },
        data: { status: 'DELETED' },
      });
      await tx.indexOutbox.create({
        data: {
          knowledgeBaseId: kb.id,
          documentId: doc.id,
          workspaceId: kb.workspaceId,
          operation: 'DELETE_DOCUMENT',
          collectionName: spec.collectionName,
          payload: { documentId: doc.id },
          status: 'PENDING',
          idempotencyKey: `delete_doc:${doc.id}:${crypto.randomUUID()}`,
        },
      });
    });

    return reply.status(200).send({ success: true, message: 'Document scheduled for deletion' });
  }

  async reprocessDocument(
    req: FastifyRequest<{ Params: { kbId: string; docId: string } }>,
    reply: FastifyReply
  ) {
    const ctx = getWorkspaceContext(req);
    const kb = await knowledgeBaseService.getKnowledgeBaseById(ctx, req.params.kbId);
    const perm = await knowledgeBaseService.resolveUserPermission(ctx, kb);
    if (!perm.canWrite) {
      throw new ForbiddenError('Write permission is required to reprocess documents');
    }

    const latestVersion = await prisma.documentVersion.findFirst({
      where: { knowledgeBaseId: kb.id, documentId: req.params.docId },
      orderBy: { versionNumber: 'desc' },
    });
    if (!latestVersion) {
      throw new NotFoundError(`Document '${req.params.docId}' has no versions`);
    }

    const spec = qdrantCollectionRegistry.resolveForKnowledgeBase(kb);
    const outbox = await prisma.indexOutbox.upsert({
      where: {
        idempotencyKey: `outbox:reprocess:${latestVersion.id}:${Date.now()}`,
      },
      create: {
        knowledgeBaseId: kb.id,
        documentId: latestVersion.documentId,
        documentVersionId: latestVersion.id,
        workspaceId: kb.workspaceId,
        operation: 'UPSERT_VERSION',
        collectionName: spec.collectionName,
        payload: { documentVersionId: latestVersion.id, reprocess: true },
        status: 'PENDING',
        idempotencyKey: `outbox:reprocess:${latestVersion.id}:${crypto.randomUUID()}`,
      },
      update: { status: 'PENDING', nextRunAt: new Date() },
    });

    return reply.status(202).send({ success: true, data: { outboxId: outbox.id } });
  }

  async reindexKnowledgeBase(req: FastifyRequest<{ Params: { kbId: string } }>, reply: FastifyReply) {
    const ctx = getWorkspaceContext(req);
    const kb = await knowledgeBaseService.getKnowledgeBaseById(ctx, req.params.kbId);
    const perm = await knowledgeBaseService.resolveUserPermission(ctx, kb);
    if (!perm.canManage) {
      throw new ForbiddenError('Admin or owner permission is required to rebuild knowledge base index');
    }
    const enqueuedCount = await indexOutboxWorker.enqueueKnowledgeBaseRebuild(kb.id);
    return reply.status(202).send({ success: true, data: { enqueuedVersions: enqueuedCount } });
  }

  async getIndexingHealth(req: FastifyRequest<{ Params: { kbId: string } }>, reply: FastifyReply) {
    const ctx = getWorkspaceContext(req);
    const kb = await knowledgeBaseService.getKnowledgeBaseById(ctx, req.params.kbId);
    const [outboxCounts, reconciliation] = await Promise.all([
      prisma.indexOutbox.groupBy({
        by: ['status'],
        where: { knowledgeBaseId: kb.id },
        _count: { _all: true },
      }),
      indexOutboxWorker.reconcileKnowledgeBase(kb.id, false),
    ]);
    return reply.status(200).send({
      success: true,
      data: {
        knowledgeBaseId: kb.id,
        indexingGeneration: kb.indexingGeneration,
        outboxCounts,
        reconciliation,
      },
    });
  }

  async createWithCrawler(req: FastifyRequest, reply: FastifyReply) {
    const body = createKbCrawlSchema.parse(req.body);
    const ctx = getWorkspaceContext(req);
    const crawler = await crawlerService.createCrawler(body, ctx);
    if (!crawler.knowledgeBaseId) {
      throw new BadRequestError('Failed to associate a KnowledgeBase with crawler');
    }
    const kb = await knowledgeBaseService.getKnowledgeBaseById(ctx, crawler.knowledgeBaseId);
    return reply.status(201).send({
      success: true,
      data: {
        knowledgeBase: kb,
        crawler: {
          id: crawler.id,
          name: crawler.name,
          baseUrl: crawler.baseUrl,
          sitemapUrl: crawler.sitemapUrl,
          isRunning: crawler.isRunning,
        },
        ...(crawler.crawlRunId ? { crawlRunId: crawler.crawlRunId } : {}),
      },
    });
  }

  async startKbCrawl(
    req: FastifyRequest<{ Params: { kbId: string }; Querystring: { full?: string }; Body: { full?: boolean } }>,
    reply: FastifyReply
  ) {
    const ctx = getWorkspaceContext(req);
    const kb = await knowledgeBaseService.getKnowledgeBaseById(ctx, req.params.kbId);
    const perm = await knowledgeBaseService.resolveUserPermission(ctx, kb);
    if (!perm.canWrite) {
      throw new ForbiddenError('Write permission is required to start a crawl');
    }
    const crawler = (kb as any).crawlers?.[0];
    if (!crawler) {
      throw new NotFoundError('No crawler is linked to this knowledge base');
    }
    const isFull = req.query?.full === 'true' || Boolean(req.body?.full);
    const { crawlRunId } = await crawlerService.triggerCrawl(crawler.id, isFull);
    return reply.status(202).send({
      success: true,
      message: isFull ? 'Full crawl started' : 'Crawl started',
      data: { knowledgeBaseId: kb.id, crawlerId: crawler.id, crawlRunId, status: 'RUNNING' },
    });
  }

  async cancelKbCrawl(req: FastifyRequest<{ Params: { kbId: string } }>, reply: FastifyReply) {
    const ctx = getWorkspaceContext(req);
    const kb = await knowledgeBaseService.getKnowledgeBaseById(ctx, req.params.kbId);
    const perm = await knowledgeBaseService.resolveUserPermission(ctx, kb);
    if (!perm.canWrite) {
      throw new ForbiddenError('Write permission is required to cancel a crawl');
    }
    const crawler = (kb as any).crawlers?.[0];
    if (!crawler) {
      throw new NotFoundError('No crawler is linked to this knowledge base');
    }
    const result = await crawlerService.cancelCrawl(crawler.id);
    return reply.status(200).send({ ...result, data: { knowledgeBaseId: kb.id, crawlerId: crawler.id } });
  }

  async listKbCrawlRuns(req: FastifyRequest<{ Params: { kbId: string } }>, reply: FastifyReply) {
    const ctx = getWorkspaceContext(req);
    const kb = await knowledgeBaseService.getKnowledgeBaseById(ctx, req.params.kbId);
    const crawlerIds = ((kb as any).crawlers || []).map((c: any) => c.id);
    if (crawlerIds.length === 0) {
      return reply.status(200).send({ success: true, data: [] });
    }
    const runs = await prisma.crawlRun.findMany({
      where: { crawlerId: { in: crawlerIds } },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });
    const serialized = runs.map((r) => ({
      ...r,
      storageUsedBytes: Number(r.storageUsedBytes ?? 0),
    }));
    return reply.status(200).send({ success: true, data: serialized });
  }

  async testRetrieval(req: FastifyRequest<{ Params: { kbId: string } }>, reply: FastifyReply) {
    const body = testRetrievalSchema.parse(req.body);
    const ctx = getWorkspaceContext(req);
    const result = await knowledgeBaseService.testRetrieval(ctx, req.params.kbId, body);
    return reply.status(200).send({ success: true, data: result });
  }

  async attachToAgent(req: FastifyRequest<{ Params: { agentId: string } }>, reply: FastifyReply) {
    const body = attachKbSchema.parse(req.body);
    const ctx = getWorkspaceContext(req);
    const link = await knowledgeBaseService.attachToAgent(ctx, req.params.agentId, body);
    return reply.status(201).send({ success: true, data: link });
  }

  async detachFromAgent(
    req: FastifyRequest<{ Params: { agentId: string; kbId: string } }>,
    reply: FastifyReply
  ) {
    const ctx = getWorkspaceContext(req);
    await knowledgeBaseService.detachFromAgent(ctx, req.params.agentId, req.params.kbId);
    return reply.status(200).send({ success: true, message: 'Knowledge base detached' });
  }

  async listAgentKbs(req: FastifyRequest<{ Params: { agentId: string } }>, reply: FastifyReply) {
    const ctx = getWorkspaceContext(req);
    const links = await knowledgeBaseService.listAgentKnowledgeBases(ctx, req.params.agentId);
    return reply.status(200).send({ success: true, data: links });
  }
}

export const knowledgeController = new KnowledgeController();
export default knowledgeController;

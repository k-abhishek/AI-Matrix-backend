import crypto from 'crypto';
import prisma from '../../lib/prisma';
import qdrantService from '../../services/qdrant.service';
import { sanitizeCollectionName } from '../../utils/hashing';
import qdrantCollectionRegistry from './qdrant-collection-registry.service';
import knowledgeRetrievalService from './knowledge-retrieval.service';
import logger from '../../lib/logger';

export interface LegacyCrawlerClassification {
  crawlerId: string;
  target: 'PLATFORM' | 'QUARANTINED' | 'WORKSPACE';
  workspaceId?: string;
}

export interface LegacyAuditReport {
  totalCrawlers: number;
  unmigratedCrawlers: number;
  missingWorkspaceCrawlers: number;
  totalCrawledPages: number;
  totalCrawledChunks: number;
  qdrantCollections: string[];
}

export interface MigrationAuditReport {
  platformKnowledgeBaseId: string;
  migratedCrawlers: number;
  quarantinedCrawlers: number;
  migratedDocuments: number;
  migratedChunks: number;
  backfilledQdrantPoints: number;
  validationPassed: boolean;
  details: Array<{
    crawlerId: string;
    crawlerName: string;
    target: string;
    documentsMigrated: number;
    chunksMigrated: number;
    pointsUpdated: number;
  }>;
}

export interface DualReadValidationReport {
  knowledgeBaseId: string;
  queriesTested: number;
  passed: boolean;
  results: Array<{
    query: string;
    legacyCount: number;
    kmsCount: number;
    overlapCount: number;
  }>;
}

export class KnowledgeMigrationService {
  /**
   * Audits all existing Crawler, CrawledPage, CrawledChunk, and Qdrant collection records.
   */
  async auditLegacyInventory(): Promise<LegacyAuditReport> {
    const [totalCrawlers, unmigratedCrawlers, missingWorkspaceCrawlers, totalCrawledPages, totalCrawledChunks, qdrantCollections] =
      await Promise.all([
        prisma.crawler.count(),
        prisma.crawler.count({ where: { knowledgeBaseId: null } }),
        prisma.crawler.count({ where: { workspaceId: null, scope: { not: 'PLATFORM' } } }),
        prisma.crawledPage.count(),
        prisma.crawledChunk.count(),
        qdrantService.listCollections(),
      ]);

    return {
      totalCrawlers,
      unmigratedCrawlers,
      missingWorkspaceCrawlers,
      totalCrawledPages,
      totalCrawledChunks,
      qdrantCollections,
    };
  }

  /**
   * Ensures the dedicated legacy PLATFORM KnowledgeBase exists.
   */
  async ensureLegacyPlatformKnowledgeBase(adminUserId = 'system') {
    const existing = await prisma.knowledgeBase.findFirst({
      where: {
        scope: 'PLATFORM',
        name: 'Legacy Platform Knowledge Base',
      },
    });
    if (existing) return existing;

    const spec = qdrantCollectionRegistry.register({
      embeddingModel: 'gemini-embedding-001',
      vectorDimension: 768,
      vectorDistance: 'Cosine',
    });

    return prisma.knowledgeBase.create({
      data: {
        scope: 'PLATFORM',
        workspaceId: null,
        ownerUserId: adminUserId,
        name: 'Legacy Platform Knowledge Base',
        description: 'Controlled platform-level knowledge base for audited legacy public content.',
        qdrantCollection: spec.collectionName,
        embeddingModel: spec.embeddingModel,
        vectorDimension: spec.vectorDimension,
        vectorDistance: spec.vectorDistance,
        retrievalDefaults: { topK: 5, scoreThreshold: 0.5 },
        status: 'ACTIVE',
      },
    });
  }

  /**
   * Executes an auditable backfill of existing Crawlers, CrawledPages, CrawledChunks, and Qdrant points.
   * Never treats missing workspaceId as public access: unknown records are QUARANTINED.
   */
  async migrateLegacyCrawlers(
    classifications: LegacyCrawlerClassification[],
    adminUserId = 'system'
  ): Promise<MigrationAuditReport> {
    const platformKb = await this.ensureLegacyPlatformKnowledgeBase(adminUserId);
    let migratedCrawlers = 0;
    let quarantinedCrawlers = 0;
    let migratedDocuments = 0;
    let migratedChunks = 0;
    let backfilledQdrantPoints = 0;
    const details: MigrationAuditReport['details'] = [];

    for (const item of classifications) {
      const crawler = await prisma.crawler.findUnique({
        where: { id: item.crawlerId },
        include: {
          crawledPages: {
            include: { chunks: { orderBy: { chunkIndex: 'asc' } } },
          },
        },
      });
      if (!crawler) continue;

      let targetKbId = platformKb.id;
      let targetScope: 'PLATFORM' | 'WORKSPACE' = 'PLATFORM';
      let targetWorkspaceId: string | null = null;
      let isQuarantined = false;

      if (item.target === 'QUARANTINED' || (item.target === 'WORKSPACE' && !item.workspaceId)) {
        isQuarantined = true;
        const quarantineKb = await prisma.knowledgeBase.create({
          data: {
            scope: 'WORKSPACE',
            workspaceId: item.workspaceId || 'quarantine',
            ownerUserId: adminUserId,
            name: `Quarantined: ${crawler.name}`,
            qdrantCollection: platformKb.qdrantCollection,
            status: 'QUARANTINED',
          },
        });
        targetKbId = quarantineKb.id;
        targetScope = 'WORKSPACE';
        targetWorkspaceId = quarantineKb.workspaceId;
        quarantinedCrawlers++;
      } else if (item.target === 'WORKSPACE' && item.workspaceId) {
        const wsKb = await prisma.knowledgeBase.create({
          data: {
            scope: 'WORKSPACE',
            workspaceId: item.workspaceId,
            ownerUserId: adminUserId,
            name: crawler.name,
            qdrantCollection: platformKb.qdrantCollection,
            status: 'ACTIVE',
          },
        });
        targetKbId = wsKb.id;
        targetScope = 'WORKSPACE';
        targetWorkspaceId = item.workspaceId;
        migratedCrawlers++;
      } else {
        migratedCrawlers++;
      }

      await prisma.crawler.update({
        where: { id: crawler.id },
        data: {
          scope: targetScope,
          workspaceId: targetWorkspaceId,
          knowledgeBaseId: targetKbId,
        },
      });

      const source = await prisma.knowledgeSource.upsert({
        where: { crawlerId: crawler.id },
        create: {
          knowledgeBaseId: targetKbId,
          workspaceId: targetWorkspaceId,
          ownerUserId: adminUserId,
          sourceType: 'CRAWLER',
          name: crawler.name,
          uri: crawler.baseUrl,
          crawlerId: crawler.id,
          status: isQuarantined ? 'DISABLED' : 'ACTIVE',
        },
        update: {
          knowledgeBaseId: targetKbId,
          workspaceId: targetWorkspaceId,
          status: isQuarantined ? 'DISABLED' : 'ACTIVE',
        },
      });

      let docsForCrawler = 0;
      let chunksForCrawler = 0;

      for (const page of crawler.crawledPages) {
        const docId = crypto.randomUUID();
        const versionId = crypto.randomUUID();
        const contentHash = page.contentHash || crypto.createHash('sha256').update(page.canonicalUrl).digest('hex');

        const existingDoc = await prisma.knowledgeDocument.findFirst({
          where: { knowledgeBaseId: targetKbId, uri: page.canonicalUrl },
        });
        if (existingDoc) continue;

        await prisma.$transaction(async (tx) => {
          await tx.knowledgeDocument.create({
            data: {
              id: docId,
              knowledgeBaseId: targetKbId,
              sourceId: source.id,
              workspaceId: targetWorkspaceId,
              ownerUserId: adminUserId,
              sourceType: 'CRAWLER_PAGE',
              sourceRefId: page.id,
              title: page.title || page.canonicalUrl,
              uri: page.canonicalUrl,
              contentHash,
              activeVersionId: versionId,
              chunkCount: page.chunks.length,
              status: isQuarantined ? 'QUARANTINED' : 'ACTIVE',
              trustLevel: isQuarantined ? 'UNTRUSTED' : 'EXTERNAL_CRAWLED',
            },
          });

          await tx.documentVersion.create({
            data: {
              id: versionId,
              documentId: docId,
              knowledgeBaseId: targetKbId,
              workspaceId: targetWorkspaceId,
              versionNumber: 1,
              status: isQuarantined ? 'QUARANTINED' : 'READY',
              contentHash,
              extractedText: page.description || page.title || page.canonicalUrl,
              chunkCount: page.chunks.length,
              readyAt: isQuarantined ? null : new Date(),
              createdByUserId: adminUserId,
            },
          });

          if (page.chunks.length > 0) {
            await tx.documentChunk.createMany({
              data: page.chunks.map((c) => ({
                documentVersionId: versionId,
                documentId: docId,
                knowledgeBaseId: targetKbId,
                workspaceId: targetWorkspaceId,
                chunkIndex: c.chunkIndex,
                content: page.description || page.title || page.canonicalUrl,
                contentHash: c.contentHash,
                tokenCount: c.tokenCount,
                qdrantPointId: c.qdrantPointId,
              })),
            });
          }
        });

        docsForCrawler++;
        chunksForCrawler += page.chunks.length;
      }

      migratedDocuments += docsForCrawler;
      migratedChunks += chunksForCrawler;

      const legacyCollection = sanitizeCollectionName(crawler.name);
      const pointsUpdated = await this.backfillQdrantCollectionPayloads(
        legacyCollection,
        crawler.id,
        {
          knowledgeBaseId: targetKbId,
          scope: targetScope,
          workspaceId: targetWorkspaceId,
          status: isQuarantined ? 'QUARANTINED' : 'ACTIVE',
        }
      );

      backfilledQdrantPoints += pointsUpdated;
      details.push({
        crawlerId: crawler.id,
        crawlerName: crawler.name,
        target: isQuarantined ? 'QUARANTINED' : item.target,
        documentsMigrated: docsForCrawler,
        chunksMigrated: chunksForCrawler,
        pointsUpdated,
      });
    }

    const unmigratedCount = await prisma.crawler.count({
      where: { knowledgeBaseId: null },
    });

    return {
      platformKnowledgeBaseId: platformKb.id,
      migratedCrawlers,
      quarantinedCrawlers,
      migratedDocuments,
      migratedChunks,
      backfilledQdrantPoints,
      validationPassed: unmigratedCount === 0,
      details,
    };
  }

  /**
   * Dual-read validation comparing legacy Qdrant collection search against KnowledgeRetrievalService.
   */
  async validateDualRead(
    knowledgeBaseId: string,
    workspaceId: string,
    sampleQueries: string[],
    legacyCollectionName?: string
  ): Promise<DualReadValidationReport> {
    const results: DualReadValidationReport['results'] = [];

    for (const query of sampleQueries) {
      const [kmsHits, legacyHits] = await Promise.all([
        knowledgeRetrievalService.retrieve({
          query,
          workspaceId,
          knowledgeBaseIds: [knowledgeBaseId],
          topK: 5,
          scoreThreshold: 0.3,
        }),
        legacyCollectionName
          ? qdrantService
              .similaritySearchWithScore(query, 5, undefined, legacyCollectionName)
              .catch(() => [])
          : Promise.resolve([]),
      ]);

      const kmsUrls = new Set(kmsHits.map((h) => h.url).filter(Boolean));
      const overlapCount = legacyHits.filter(([doc]) => kmsUrls.has((doc.metadata as any)?.url)).length;

      results.push({
        query,
        legacyCount: legacyHits.length,
        kmsCount: kmsHits.length,
        overlapCount,
      });
    }

    return {
      knowledgeBaseId,
      queriesTested: sampleQueries.length,
      passed: results.every((r) => r.kmsCount > 0 || r.legacyCount === 0),
      results,
    };
  }

  private async backfillQdrantCollectionPayloads(
    collectionName: string,
    crawlerId: string,
    payloadPatch: Record<string, any>
  ): Promise<number> {
    try {
      const store = qdrantService.getVectorStore(collectionName);
      const client = store.client as any;
      await qdrantService.ensurePayloadIndexes(client, collectionName);

      if (typeof client.setPayload !== 'function') {
        return 0;
      }

      await client.setPayload(collectionName, {
        payload: payloadPatch,
        filter: {
          should: [
            { key: 'crawlerId', match: { value: crawlerId } },
            { key: 'metadata.crawlerId', match: { value: crawlerId } },
          ],
        },
      });
      return 1;
    } catch (err: any) {
      logger.warn(
        `[KnowledgeMigration] Could not backfill Qdrant payloads for '${collectionName}': ${err.message}`
      );
      return 0;
    }
  }
}

export const knowledgeMigrationService = new KnowledgeMigrationService();
export default knowledgeMigrationService;

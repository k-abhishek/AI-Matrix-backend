import { Prisma } from '@prisma/client';
import prisma from '../../lib/prisma';
import qdrantService from '../../services/qdrant.service';
import { ForbiddenError, NotFoundError } from '../../lib/errors';
import guardrailsOrchestrator from '../guardrails/guardrails.orchestrator';
import { ProvenanceScanStatus, TrustLevel } from '../../types/guardrails.types';
import qdrantCollectionRegistry from './qdrant-collection-registry.service';
import logger from '../../lib/logger';

export interface ScopedRetrievalInput {
  query: string;
  workspaceId: string;
  userId?: string;
  orgRole?: string;
  agentId?: string;
  knowledgeBaseIds: string[];
  topK?: number;
  scoreThreshold?: number;
  enableRerank?: boolean;
  metadataFilters?: Record<string, any>;
}

export interface RetrievalCitation {
  index: number;
  title?: string;
  uri?: string;
  knowledgeBaseId?: string;
  documentId?: string;
  documentVersionId?: string;
  versionNumber?: number;
  pageNumber?: number | null;
  slideNumber?: number | null;
  sectionPath?: string | null;
  heading?: string | null;
  timestampStart?: number | null;
  timestampEnd?: number | null;
}

export interface RetrievedKnowledgeChunk {
  index: number;
  chunkId?: string;
  knowledgeBaseId?: string;
  documentId?: string;
  documentVersionId?: string;
  pageId?: string;
  crawlerId?: string;
  title?: string;
  url?: string;
  content: string;
  score: number;
  retrievalSource?: 'VECTOR' | 'FTS' | 'HYBRID';
  citation?: RetrievalCitation;
  trustLevel?: TrustLevel;
  provenanceSource?: string;
  scanStatus?: ProvenanceScanStatus;
  untrustedData?: boolean;
}

interface CandidateHit {
  key: string;
  chunkId?: string;
  qdrantPointId?: string;
  knowledgeBaseId?: string;
  documentId?: string;
  documentVersionId?: string;
  pageId?: string;
  crawlerId?: string;
  title?: string;
  url?: string;
  content: string;
  score: number;
  source: 'VECTOR' | 'FTS';
  meta: Record<string, any>;
}

export class KnowledgeRetrievalService {
  /**
   * Executes permission-aware hybrid retrieval (Qdrant vector + PostgreSQL FTS + RRF)
   * strictly scoped to authorized KnowledgeBases, caller workspaceId/userId, and active versions.
   */
  async retrieve(input: ScopedRetrievalInput): Promise<RetrievedKnowledgeChunk[]> {
    const {
      query,
      workspaceId,
      userId,
      orgRole,
      agentId,
      knowledgeBaseIds,
      topK = 5,
      scoreThreshold = 0.5,
      enableRerank = true,
      metadataFilters,
    } = input;

    if (!knowledgeBaseIds || knowledgeBaseIds.length === 0 || !query.trim()) {
      return [];
    }

    // 1. Verify all requested KBs are ACTIVE and accessible to this workspace/user
    const kbs = await prisma.knowledgeBase.findMany({
      where: {
        id: { in: knowledgeBaseIds },
        status: 'ACTIVE',
        OR: [
          { scope: 'WORKSPACE', workspaceId },
          { scope: 'PLATFORM' },
          ...(userId ? [{ scope: 'USER' as const, ownerUserId: userId }] : []),
          ...(userId ? [{ members: { some: { userId } } }] : []),
        ],
      },
    });

    if (kbs.length === 0) {
      return [];
    }

    // If agentId is supplied, enforce AgentKnowledgeBase eligibility
    let eligibleKbs = kbs;
    if (agentId && typeof (prisma as any).agentKnowledgeBase?.findMany === 'function') {
      const agentLinks = await prisma.agentKnowledgeBase.findMany({
        where: {
          agentId,
          knowledgeBaseId: { in: kbs.map((k) => k.id) },
          isEnabled: true,
          canRead: true,
        },
        select: { knowledgeBaseId: true },
      });
      if (agentLinks.length > 0) {
        const linkedSet = new Set(agentLinks.map((l) => l.knowledgeBaseId));
        eligibleKbs = kbs.filter((k) => linkedSet.has(k.id));
      }
    }

    if (eligibleKbs.length === 0) {
      return [];
    }

    const authorizedKbIds = eligibleKbs.map((k) => k.id);
    const workspaceKbIds = eligibleKbs.filter((kb) => kb.scope === 'WORKSPACE').map((kb) => kb.id);
    const platformKbIds = eligibleKbs.filter((kb) => kb.scope === 'PLATFORM').map((kb) => kb.id);
    const userKbIds = eligibleKbs.filter((kb) => kb.scope === 'USER').map((kb) => kb.id);
    const collections = [
      ...new Set(
        eligibleKbs.map((kb) => {
          const spec = qdrantCollectionRegistry.resolveForKnowledgeBase(kb);
          return kb.qdrantCollection || spec.collectionName;
        })
      ),
    ];

    const candidateLimit = Math.min(50, Math.max(10, topK * 4));
    const filter = qdrantService.buildTenantFilter({
      workspaceId,
      userId,
      workspaceKbIds,
      platformKbIds,
      userKbIds,
      metadataFilters,
    });

    // 2. Parallel Vector Search (Qdrant) + Full-Text Search (PostgreSQL)
    const [vectorHits, ftsHits] = await Promise.all([
      this.searchVector(query, candidateLimit, collections, filter, scoreThreshold),
      this.searchPostgresFts(query, authorizedKbIds, candidateLimit),
    ]);

    // 3. Reciprocal Rank Fusion (RRF) + Optional Reranking
    const fused = this.fuseWithRrf(vectorHits, ftsHits, query, topK * 2, enableRerank);
    if (fused.length === 0) {
      return [];
    }

    // 4. Canonical PG Validation & Document-level ACL Enforcement
    const hydrated = await this.hydrateAndAuthorize(fused, {
      workspaceId,
      userId,
      orgRole,
      agentId,
    });

    const sliced = hydrated.slice(0, topK);

    // 5. Guardrails Retrieval-Time Content Inspection
    const validated: RetrievedKnowledgeChunk[] = [];
    for (let i = 0; i < sliced.length; i++) {
      const item = sliced[i];
      const trustLevel: TrustLevel =
        (item.meta.trustLevel as TrustLevel) ||
        (item.url ? 'EXTERNAL_CRAWLED' : 'WORKSPACE_VERIFIED');

      const scan = await guardrailsOrchestrator.evaluate({
        documents: [item.content],
        context: {
          workspaceId,
          userId,
          agentId,
          stage: 'RETRIEVED_CONTEXT',
          trustLevel,
          source: trustLevel === 'WORKSPACE_VERIFIED' ? 'workspace_verified' : 'external_crawled',
        },
      });

      const isBlockedOrSanitized = scan.action === 'BLOCK' || scan.action === 'SANITIZE';

      const citation: RetrievalCitation = {
        index: i + 1,
        title: item.title,
        uri: item.url,
        knowledgeBaseId: item.knowledgeBaseId,
        documentId: item.documentId,
        documentVersionId: item.documentVersionId,
        versionNumber: item.meta.versionNumber,
        pageNumber: item.meta.pageNumber ?? null,
        slideNumber: item.meta.slideNumber ?? null,
        sectionPath: item.meta.sectionPath ?? null,
        heading: item.meta.heading ?? null,
        timestampStart: item.meta.timestampStart ?? null,
        timestampEnd: item.meta.timestampEnd ?? null,
      };

      validated.push({
        index: i + 1,
        chunkId: item.chunkId,
        knowledgeBaseId: item.knowledgeBaseId,
        documentId: item.documentId,
        documentVersionId: item.documentVersionId,
        pageId: item.pageId,
        crawlerId: item.crawlerId,
        title: item.title,
        url: item.url,
        content: isBlockedOrSanitized
          ? scan.sanitizedText || '[CONTENT_REDACTED_BY_GUARDRAILS]'
          : item.content,
        score: Number(item.score.toFixed(4)),
        retrievalSource: item.retrievalSource,
        citation,
        trustLevel,
        provenanceSource: item.meta.provenanceSource || item.url || item.documentId,
        scanStatus: isBlockedOrSanitized ? 'FLAGGED_SANITIZED' : (item.meta.scanStatus || 'VERIFIED_CLEAN'),
        untrustedData: true,
      });
    }

    return validated;
  }

  private async searchVector(
    query: string,
    limit: number,
    collections: string[],
    filter: Record<string, any>,
    scoreThreshold: number
  ): Promise<CandidateHit[]> {
    try {
      const scored = await qdrantService.similaritySearchWithScoreAcrossCollections(
        query.trim(),
        limit,
        collections,
        filter
      );

      return scored
        .filter(([, score]) => score >= scoreThreshold)
        .map(([doc, score]) => {
          const meta = (doc.metadata || {}) as Record<string, any>;
          const pointId = String(doc.id || '');
          const key = meta.documentVersionId
            ? `${meta.documentVersionId}:${meta.chunkIndex ?? pointId}`
            : pointId || doc.pageContent.slice(0, 64);

          return {
            key,
            qdrantPointId: pointId || undefined,
            knowledgeBaseId: meta.knowledgeBaseId,
            documentId: meta.documentId,
            documentVersionId: meta.documentVersionId,
            pageId: meta.pageId,
            crawlerId: meta.crawlerId,
            title: meta.title,
            url: meta.url,
            content: doc.pageContent,
            score,
            source: 'VECTOR' as const,
            meta,
          };
        });
    } catch (err: any) {
      logger.warn(`[KnowledgeRetrieval] Vector search failed: ${err.message}`);
      return [];
    }
  }

  private async searchPostgresFts(
    query: string,
    knowledgeBaseIds: string[],
    limit: number
  ): Promise<CandidateHit[]> {
    if (typeof (prisma as any).$queryRaw !== 'function') {
      return [];
    }

    try {
      const rows = await prisma.$queryRaw<
        Array<{
          id: string;
          documentVersionId: string;
          documentId: string;
          knowledgeBaseId: string;
          chunkIndex: number;
          content: string;
          qdrantPointId: string;
          pageNumber: number | null;
          slideNumber: number | null;
          sectionPath: string | null;
          heading: string | null;
          timestampStart: number | null;
          timestampEnd: number | null;
          title: string;
          uri: string | null;
          versionNumber: number;
          rank: number;
        }>
      >`
        SELECT
          dc."id",
          dc."documentVersionId",
          dc."documentId",
          dc."knowledgeBaseId",
          dc."chunkIndex",
          dc."content",
          dc."qdrantPointId",
          dc."pageNumber",
          dc."slideNumber",
          dc."sectionPath",
          dc."heading",
          dc."timestampStart",
          dc."timestampEnd",
          kd."title",
          kd."uri",
          dv."versionNumber",
          ts_rank_cd(to_tsvector('english', dc."content"), websearch_to_tsquery('english', ${query})) AS "rank"
        FROM "document_chunks" dc
        INNER JOIN "document_versions" dv ON dv."id" = dc."documentVersionId"
        INNER JOIN "knowledge_documents" kd ON kd."id" = dc."documentId"
        WHERE dc."knowledgeBaseId" IN (${Prisma.join(knowledgeBaseIds)})
          AND dv."status" = 'READY'
          AND kd."status" = 'ACTIVE'
          AND kd."deletedAt" IS NULL
          AND to_tsvector('english', dc."content") @@ websearch_to_tsquery('english', ${query})
        ORDER BY "rank" DESC
        LIMIT ${limit};
      `;

      return rows.map((r) => ({
        key: `${r.documentVersionId}:${r.chunkIndex}`,
        chunkId: r.id,
        qdrantPointId: r.qdrantPointId,
        knowledgeBaseId: r.knowledgeBaseId,
        documentId: r.documentId,
        documentVersionId: r.documentVersionId,
        title: r.title,
        url: r.uri || undefined,
        content: r.content,
        score: Number(r.rank) || 0.5,
        source: 'FTS' as const,
        meta: {
          versionNumber: r.versionNumber,
          pageNumber: r.pageNumber,
          slideNumber: r.slideNumber,
          sectionPath: r.sectionPath,
          heading: r.heading,
          timestampStart: r.timestampStart,
          timestampEnd: r.timestampEnd,
        },
      }));
    } catch (err: any) {
      logger.debug(`[KnowledgeRetrieval] PG FTS query skipped/failed: ${err.message}`);
      return [];
    }
  }

  private fuseWithRrf(
    vectorHits: CandidateHit[],
    ftsHits: CandidateHit[],
    query: string,
    limit: number,
    enableRerank: boolean,
    rrfK = 60
  ): Array<CandidateHit & { retrievalSource: 'VECTOR' | 'FTS' | 'HYBRID' }> {
    const fused = new Map<
      string,
      { item: CandidateHit; rrfScore: number; sources: Set<'VECTOR' | 'FTS'> }
    >();

    const addList = (list: CandidateHit[], weight: number) => {
      list.forEach((item, rank) => {
        const contribution = weight / (rrfK + rank + 1);
        const existing = fused.get(item.key);
        if (existing) {
          existing.rrfScore += contribution;
          existing.sources.add(item.source);
          // Prefer FTS/PG canonical content when available
          if (item.source === 'FTS') {
            existing.item = { ...existing.item, ...item, meta: { ...existing.item.meta, ...item.meta } };
          }
        } else {
          fused.set(item.key, {
            item,
            rrfScore: contribution,
            sources: new Set([item.source]),
          });
        }
      });
    };

    addList(vectorHits, 1.0);
    addList(ftsHits, 1.1);

    const queryTerms = query
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => t.length > 2);

    return Array.from(fused.values())
      .map(({ item, rrfScore, sources }) => {
        let finalScore = rrfScore;
        if (enableRerank && queryTerms.length > 0) {
          const lower = item.content.toLowerCase();
          const termMatches = queryTerms.filter((t) => lower.includes(t)).length;
          const coverage = termMatches / queryTerms.length;
          finalScore = rrfScore * (1 + coverage * 0.35);
        }
        const retrievalSource: 'VECTOR' | 'FTS' | 'HYBRID' =
          sources.size > 1 ? 'HYBRID' : item.source;
        return {
          ...item,
          score: Math.min(1, finalScore * 20),
          retrievalSource,
        };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }

  private async hydrateAndAuthorize(
    candidates: Array<CandidateHit & { retrievalSource: 'VECTOR' | 'FTS' | 'HYBRID' }>,
    ctx: { workspaceId: string; userId?: string; orgRole?: string; agentId?: string }
  ) {
    const docIds = [...new Set(candidates.map((c) => c.documentId).filter(Boolean) as string[])];
    const versionIds = [
      ...new Set(candidates.map((c) => c.documentVersionId).filter(Boolean) as string[]),
    ];

    if (
      docIds.length === 0 ||
      typeof (prisma as any).knowledgeDocument?.findMany !== 'function'
    ) {
      // Legacy crawler points without documentId pass through
      return candidates;
    }

    const [docs, versions] = await Promise.all([
      prisma.knowledgeDocument.findMany({
        where: { id: { in: docIds } },
        include: { accessControls: true },
      }),
      versionIds.length > 0
        ? prisma.documentVersion.findMany({
            where: { id: { in: versionIds } },
            select: { id: true, status: true, versionNumber: true },
          })
        : Promise.resolve([]),
    ]);

    const docMap = new Map(docs.map((d) => [d.id, d]));
    const versionMap = new Map(versions.map((v) => [v.id, v]));

    return candidates.filter((c) => {
      if (!c.documentId) return true;
      const doc = docMap.get(c.documentId);
      if (!doc || doc.deletedAt || doc.status === 'QUARANTINED' || doc.status === 'DELETED') {
        return false;
      }

      if (c.documentVersionId) {
        const ver = versionMap.get(c.documentVersionId);
        if (!ver || ver.status !== 'READY') {
          return false;
        }
        c.meta.versionNumber = ver.versionNumber;
      }

      // Enforce DocumentAccess ACLs
      const acls = (doc.accessControls || []).filter(
        (acl) => !acl.expiresAt || acl.expiresAt > new Date()
      );
      if (acls.length > 0) {
        const matches = (acl: (typeof acls)[number]) =>
          (acl.subjectType === 'USER' && ctx.userId && acl.subjectId === ctx.userId) ||
          (acl.subjectType === 'ROLE' && ctx.orgRole && acl.subjectId === ctx.orgRole) ||
          (acl.subjectType === 'AGENT' && ctx.agentId && acl.subjectId === ctx.agentId);

        if (acls.some((a) => a.accessLevel === 'DENY' && matches(a))) {
          return false;
        }
        if (!acls.some((a) => a.accessLevel !== 'DENY' && matches(a))) {
          return false;
        }
      }

      return true;
    });
  }

  /**
   * Tests retrieval directly against a single KnowledgeBase with tenant verification.
   */
  async testKnowledgeBaseRetrieval(
    kbId: string,
    workspaceId: string,
    query: string,
    options?: {
      userId?: string;
      topK?: number;
      scoreThreshold?: number;
      metadataFilters?: Record<string, any>;
    }
  ) {
    const kb = await prisma.knowledgeBase.findUnique({ where: { id: kbId } });
    if (!kb) {
      throw new NotFoundError(`Knowledge base '${kbId}' not found`);
    }
    if (kb.scope === 'WORKSPACE' && kb.workspaceId !== workspaceId) {
      throw new ForbiddenError('Knowledge base does not belong to this workspace');
    }
    if (kb.scope === 'USER' && kb.ownerUserId !== options?.userId) {
      throw new ForbiddenError('Knowledge base does not belong to this user');
    }
    if (kb.status !== 'ACTIVE') {
      throw new ForbiddenError(`Knowledge base '${kbId}' is not active`);
    }

    return this.retrieve({
      query,
      workspaceId,
      userId: options?.userId,
      knowledgeBaseIds: [kb.id],
      topK: options?.topK ?? 5,
      scoreThreshold: options?.scoreThreshold ?? 0.5,
      metadataFilters: options?.metadataFilters,
    });
  }
}

export const knowledgeRetrievalService = new KnowledgeRetrievalService();
export default knowledgeRetrievalService;

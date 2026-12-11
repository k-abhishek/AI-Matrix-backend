import crypto from 'crypto';
import {
  KnowledgeBase,
  KnowledgeBaseStatus,
  KnowledgeMemberRole,
  KnowledgeScope,
  Prisma,
} from '@prisma/client';
import prisma from '../../lib/prisma';
import {
  BadRequestError,
  ForbiddenError,
  NotFoundError,
} from '../../lib/errors';
import {
  WorkspaceContext,
  WORKSPACE_ADMIN_ROLES,
  WORKSPACE_EDITOR_ROLES,
} from '../../middleware/auth';
import qdrantCollectionRegistry from './qdrant-collection-registry.service';
import knowledgeRetrievalService from './knowledge-retrieval.service';
import env from '../../config/env';

export interface CreateKnowledgeBaseDTO {
  name: string;
  description?: string;
  scope?: 'PLATFORM' | 'WORKSPACE' | 'USER';
  embeddingModel?: string;
  vectorDimension?: number;
  vectorDistance?: 'Cosine' | 'Euclid' | 'Dot';
  retrievalDefaults?: {
    topK?: number;
    scoreThreshold?: number;
    hybridWeight?: number;
    enableRerank?: boolean;
  };
  isPlatformAdmin?: boolean;
}

export interface UpdateKnowledgeBaseDTO {
  name?: string;
  description?: string | null;
  retrievalDefaults?: Record<string, any>;
  status?: 'ACTIVE' | 'ARCHIVED';
  isPlatformAdmin?: boolean;
}

export interface ResolvedKbPermission {
  canRead: boolean;
  canWrite: boolean;
  canManage: boolean;
  role: KnowledgeMemberRole | 'PLATFORM_READER' | 'WORKSPACE_MEMBER' | null;
}

export class KnowledgeBaseService {
  /**
   * Resolves canonical server-side permissions for a user against a KnowledgeBase
   * using Clerk workspace context and PostgreSQL membership/ownership records.
   */
  async resolveUserPermission(
    ctx: WorkspaceContext,
    kb: Pick<KnowledgeBase, 'id' | 'scope' | 'workspaceId' | 'ownerUserId' | 'status'>
  ): Promise<ResolvedKbPermission> {
    if (kb.status === 'DELETED') {
      return { canRead: false, canWrite: false, canManage: false, role: null };
    }

    if (kb.scope === 'PLATFORM') {
      if (kb.status !== 'ACTIVE') {
        return { canRead: false, canWrite: false, canManage: false, role: null };
      }
      if (kb.ownerUserId === ctx.userId) {
        return { canRead: true, canWrite: true, canManage: true, role: 'OWNER' };
      }
      return { canRead: true, canWrite: false, canManage: false, role: 'PLATFORM_READER' };
    }

    if (kb.scope === 'USER') {
      if (kb.ownerUserId === ctx.userId) {
        return { canRead: true, canWrite: true, canManage: true, role: 'OWNER' };
      }
      const member = await prisma.knowledgeBaseMember.findUnique({
        where: { knowledgeBaseId_userId: { knowledgeBaseId: kb.id, userId: ctx.userId } },
      });
      if (!member) {
        return { canRead: false, canWrite: false, canManage: false, role: null };
      }
      return {
        canRead: true,
        canWrite: member.role === 'OWNER' || member.role === 'ADMIN' || member.role === 'EDITOR',
        canManage: member.role === 'OWNER' || member.role === 'ADMIN',
        role: member.role,
      };
    }

    // WORKSPACE scope: enforce strict workspaceId isolation
    if (!kb.workspaceId || kb.workspaceId !== ctx.workspaceId) {
      return { canRead: false, canWrite: false, canManage: false, role: null };
    }

    if (kb.status === 'QUARANTINED') {
      return { canRead: false, canWrite: false, canManage: false, role: null };
    }

    const member = await prisma.knowledgeBaseMember.findUnique({
      where: { knowledgeBaseId_userId: { knowledgeBaseId: kb.id, userId: ctx.userId } },
    });

    if (member) {
      return {
        canRead: true,
        canWrite: member.role === 'OWNER' || member.role === 'ADMIN' || member.role === 'EDITOR',
        canManage: member.role === 'OWNER' || member.role === 'ADMIN',
        role: member.role,
      };
    }

    // Solo personal workspace owner
    if (!ctx.isOrganization && kb.ownerUserId === ctx.userId) {
      return { canRead: true, canWrite: true, canManage: true, role: 'OWNER' };
    }

    // Clerk organization role fallback for workspace members
    if (ctx.isOrganization && ctx.orgRole) {
      if (WORKSPACE_ADMIN_ROLES.includes(ctx.orgRole as any)) {
        return { canRead: true, canWrite: true, canManage: true, role: 'ADMIN' };
      }
      if (WORKSPACE_EDITOR_ROLES.includes(ctx.orgRole as any)) {
        return { canRead: true, canWrite: true, canManage: false, role: 'EDITOR' };
      }
      if (ctx.orgRole === 'org:member') {
        return { canRead: true, canWrite: false, canManage: false, role: 'WORKSPACE_MEMBER' };
      }
    }

    return { canRead: false, canWrite: false, canManage: false, role: null };
  }

  /**
   * Resolves whether a user/agent can access a specific document (including DocumentAccess ACLs).
   */
  async resolveDocumentPermission(
    ctx: WorkspaceContext,
    documentId: string,
    agentId?: string
  ): Promise<{ allowed: boolean; reason?: string }> {
    const doc = await prisma.knowledgeDocument.findUnique({
      where: { id: documentId },
      include: { knowledgeBase: true, accessControls: true },
    });

    if (!doc || doc.deletedAt || doc.status === 'DELETED') {
      return { allowed: false, reason: 'Document not found' };
    }
    if (doc.status === 'QUARANTINED') {
      return { allowed: false, reason: 'Document is quarantined' };
    }

    const kbPerm = await this.resolveUserPermission(ctx, doc.knowledgeBase);
    if (!kbPerm.canRead) {
      return { allowed: false, reason: 'No read access to parent knowledge base' };
    }

    const activeAcls = (doc.accessControls || []).filter(
      (acl) => !acl.expiresAt || acl.expiresAt > new Date()
    );

    if (activeAcls.length === 0) {
      return { allowed: true };
    }

    const subjectMatches = (acl: (typeof activeAcls)[number]) =>
      (acl.subjectType === 'USER' && acl.subjectId === ctx.userId) ||
      (acl.subjectType === 'ROLE' && ctx.orgRole && acl.subjectId === ctx.orgRole) ||
      (acl.subjectType === 'AGENT' && agentId && acl.subjectId === agentId);

    // Explicit DENY always wins
    if (activeAcls.some((acl) => acl.accessLevel === 'DENY' && subjectMatches(acl))) {
      return { allowed: false, reason: 'Explicit document-level DENY ACL' };
    }

    // If positive ACLs exist on the document, require at least one match (unless KB OWNER/ADMIN)
    if (kbPerm.role === 'OWNER' || kbPerm.role === 'ADMIN') {
      return { allowed: true };
    }

    const hasPositiveGrant = activeAcls.some(
      (acl) => acl.accessLevel !== 'DENY' && subjectMatches(acl)
    );
    return hasPositiveGrant
      ? { allowed: true }
      : { allowed: false, reason: 'Missing required document-level ACL' };
  }

  private assertCanCreate(ctx: WorkspaceContext, scope: KnowledgeScope, isPlatformAdmin = false) {
    if (scope === 'PLATFORM' && !isPlatformAdmin) {
      throw new ForbiddenError('Workspace users cannot create PLATFORM knowledge bases');
    }
    if (
      scope === 'WORKSPACE' &&
      ctx.isOrganization &&
      (!ctx.orgRole || !WORKSPACE_EDITOR_ROLES.includes(ctx.orgRole as any))
    ) {
      throw new ForbiddenError('Workspace admin or editor role is required to create knowledge bases');
    }
  }

  async generateShortKbId(name: string): Promise<string> {
    const slug =
      name
        .toLowerCase()
        .trim()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 18) || 'kb';

    for (let attempt = 0; attempt < 5; attempt++) {
      const suffix = crypto.randomBytes(3).toString('hex');
      const candidate = `kb_${slug}_${suffix}`;
      const existing = await prisma.knowledgeBase.findUnique({
        where: { id: candidate },
        select: { id: true },
      });
      if (!existing) {
        return candidate;
      }
    }

    return `kb_${slug}_${crypto.randomBytes(4).toString('hex')}`;
  }

  async createKnowledgeBase(ctx: WorkspaceContext, input: CreateKnowledgeBaseDTO) {
    const scope: KnowledgeScope = (input.scope ?? 'WORKSPACE') as KnowledgeScope;
    this.assertCanCreate(ctx, scope, input.isPlatformAdmin);

    const embeddingModel = input.embeddingModel || env.EMBEDDING_MODEL;
    const vectorDimension = input.vectorDimension || env.QDRANT_VECTOR_SIZE;
    const vectorDistance = input.vectorDistance || ((env.QDRANT_DISTANCE as 'Cosine' | 'Euclid' | 'Dot') || 'Cosine');

    const collectionSpec = qdrantCollectionRegistry.register({
      embeddingModel,
      vectorDimension,
      vectorDistance,
    });

    const workspaceId = scope === 'PLATFORM' ? null : ctx.workspaceId;
    const kbId = await this.generateShortKbId(input.name);

    return prisma.$transaction(async (tx) => {
      const kb = await tx.knowledgeBase.create({
        data: {
          id: kbId,
          scope,
          workspaceId,
          ownerUserId: ctx.userId,
          name: input.name.trim(),
          description: input.description?.trim() || null,
          qdrantCollection: collectionSpec.collectionName,
          embeddingModel: collectionSpec.embeddingModel,
          vectorDimension: collectionSpec.vectorDimension,
          vectorDistance: collectionSpec.vectorDistance,
          retrievalDefaults: (input.retrievalDefaults ?? {
            topK: 5,
            scoreThreshold: 0.5,
          }) as Prisma.InputJsonValue,
          status: 'ACTIVE',
        },
      });

      await tx.knowledgeBaseMember.create({
        data: {
          knowledgeBaseId: kb.id,
          workspaceId,
          userId: ctx.userId,
          role: 'OWNER',
          grantedByUserId: ctx.userId,
        },
      });

      if (Array.isArray((kb as any).crawlers)) {
      (kb as any).crawlers = (kb as any).crawlers.map((c: any) => ({
        ...c,
        crawlRuns: Array.isArray(c.crawlRuns)
          ? c.crawlRuns.map((r: any) => ({
              ...r,
              storageUsedBytes: r.storageUsedBytes != null ? Number(r.storageUsedBytes) : 0,
            }))
          : [],
      }));
    }

    return kb;
    });
  }

  async listKnowledgeBases(ctx: WorkspaceContext, includeArchived = false) {
    const allowedStatuses: KnowledgeBaseStatus[] = includeArchived
      ? ['ACTIVE', 'ARCHIVED']
      : ['ACTIVE'];

    return prisma.knowledgeBase.findMany({
      where: {
        status: { in: allowedStatuses },
        OR: [
          { scope: 'PLATFORM', status: 'ACTIVE' },
          { scope: 'WORKSPACE', workspaceId: ctx.workspaceId },
          { scope: 'USER', ownerUserId: ctx.userId },
          {
            members: {
              some: { userId: ctx.userId },
            },
          },
        ],
      },
      include: {
        crawlers: {
          select: {
            id: true,
            name: true,
            baseUrl: true,
            sitemapUrl: true,
            isRunning: true,
            enabled: true,
            crawlRuns: {
              orderBy: { createdAt: 'desc' },
              take: 1,
              select: {
                id: true,
                status: true,
                totalPages: true,
                fetchedPages: true,
                cleanedPages: true,
                failedPages: true,
                totalChunks: true,
                completedAt: true,
              },
            },
          },
        },
        _count: {
          select: {
            documents: true,
            crawlers: true,
            agentLinks: true,
            members: true,
          },
        },
      },
      orderBy: { updatedAt: 'desc' },
    });
  }

  async getKnowledgeBaseById(ctx: WorkspaceContext, kbId: string) {
    const kb = await prisma.knowledgeBase.findUnique({
      where: { id: kbId },
      include: {
        crawlers: {
          select: {
            id: true,
            name: true,
            baseUrl: true,
            sitemapUrl: true,
            allowedHosts: true,
            isRunning: true,
            enabled: true,
            settings: true,
            crawlRuns: {
              orderBy: { createdAt: 'desc' },
              take: 3,
              select: {
                id: true,
                status: true,
                totalPages: true,
                fetchedPages: true,
                cleanedPages: true,
                skippedPages: true,
                failedPages: true,
                totalChunks: true,
                storageUsedBytes: true,
                startedAt: true,
                completedAt: true,
                errorMessage: true,
              },
            },
          },
        },
        sources: true,
        _count: {
          select: {
            documents: true,
            crawlers: true,
            agentLinks: true,
            members: true,
          },
        },
      },
    });

    if (!kb || kb.status === 'DELETED') {
      throw new NotFoundError(`Knowledge base '${kbId}' not found`);
    }

    const perm = await this.resolveUserPermission(ctx, kb);
    if (!perm.canRead) {
      if (kb.status === 'QUARANTINED') {
        throw new ForbiddenError('Knowledge base is quarantined');
      }
      throw new NotFoundError(`Knowledge base '${kbId}' not found`);
    }

    if (Array.isArray((kb as any).crawlers)) {
      (kb as any).crawlers = (kb as any).crawlers.map((c: any) => ({
        ...c,
        crawlRuns: Array.isArray(c.crawlRuns)
          ? c.crawlRuns.map((r: any) => ({
              ...r,
              storageUsedBytes: r.storageUsedBytes != null ? Number(r.storageUsedBytes) : 0,
            }))
          : [],
      }));
    }

    return kb;
  }

  async updateKnowledgeBase(
    ctx: WorkspaceContext,
    kbId: string,
    input: UpdateKnowledgeBaseDTO
  ) {
    const kb = await this.getKnowledgeBaseById(ctx, kbId);
    if (kb.scope === 'PLATFORM' && !input.isPlatformAdmin) {
      throw new ForbiddenError('Platform knowledge bases cannot be modified by workspace users');
    }

    const perm = await this.resolveUserPermission(ctx, kb);
    if (!perm.canWrite && !input.isPlatformAdmin) {
      throw new ForbiddenError('Insufficient permissions to update this knowledge base');
    }

    return prisma.knowledgeBase.update({
      where: { id: kb.id },
      data: {
        ...(input.name !== undefined ? { name: input.name.trim() } : {}),
        ...(input.description !== undefined ? { description: input.description?.trim() || null } : {}),
        ...(input.retrievalDefaults !== undefined
          ? { retrievalDefaults: input.retrievalDefaults as Prisma.InputJsonValue }
          : {}),
        ...(input.status !== undefined
          ? {
              status: input.status,
              archivedAt: input.status === 'ARCHIVED' ? new Date() : null,
            }
          : {}),
      },
    });
  }

  async archiveKnowledgeBase(ctx: WorkspaceContext, kbId: string) {
    const kb = await this.getKnowledgeBaseById(ctx, kbId);
    if (kb.scope === 'PLATFORM') {
      throw new ForbiddenError('Platform knowledge bases cannot be archived by workspace users');
    }
    const perm = await this.resolveUserPermission(ctx, kb);
    if (!perm.canManage) {
      throw new ForbiddenError('Admin or owner permission is required to archive a knowledge base');
    }

    return prisma.knowledgeBase.update({
      where: { id: kb.id },
      data: {
        status: 'ARCHIVED',
        archivedAt: new Date(),
      },
    });
  }

  async deleteKnowledgeBase(ctx: WorkspaceContext, kbId: string) {
    const kb = await this.getKnowledgeBaseById(ctx, kbId);
    if (kb.scope === 'PLATFORM') {
      throw new ForbiddenError('Platform knowledge bases cannot be deleted by workspace users');
    }
    const perm = await this.resolveUserPermission(ctx, kb);
    if (!perm.canManage) {
      throw new ForbiddenError('Admin or owner permission is required to delete a knowledge base');
    }

    return prisma.$transaction(async (tx) => {
      const deleted = await tx.knowledgeBase.update({
        where: { id: kb.id },
        data: {
          status: 'DELETED',
          archivedAt: new Date(),
        },
      });

      await tx.indexOutbox.create({
        data: {
          knowledgeBaseId: kb.id,
          workspaceId: kb.workspaceId,
          operation: 'DELETE_KB',
          collectionName: kb.qdrantCollection,
          payload: { knowledgeBaseId: kb.id },
          status: 'PENDING',
          idempotencyKey: `delete_kb:${kb.id}:${crypto.randomUUID()}`,
        },
      });

      return deleted;
    });
  }

  // ==========================================
  // MEMBERSHIP MANAGEMENT
  // ==========================================

  async listMembers(ctx: WorkspaceContext, kbId: string) {
    await this.getKnowledgeBaseById(ctx, kbId);
    return prisma.knowledgeBaseMember.findMany({
      where: { knowledgeBaseId: kbId },
      orderBy: { createdAt: 'asc' },
    });
  }

  async grantMemberAccess(
    ctx: WorkspaceContext,
    kbId: string,
    targetUserId: string,
    role: KnowledgeMemberRole
  ) {
    const kb = await this.getKnowledgeBaseById(ctx, kbId);
    if (kb.scope === 'PLATFORM') {
      throw new ForbiddenError('Platform knowledge base membership cannot be modified by workspace users');
    }
    const perm = await this.resolveUserPermission(ctx, kb);
    if (!perm.canManage) {
      throw new ForbiddenError('Admin or owner permission is required to manage members');
    }

    return prisma.knowledgeBaseMember.upsert({
      where: {
        knowledgeBaseId_userId: { knowledgeBaseId: kb.id, userId: targetUserId },
      },
      create: {
        knowledgeBaseId: kb.id,
        workspaceId: kb.workspaceId,
        userId: targetUserId,
        role,
        grantedByUserId: ctx.userId,
      },
      update: {
        role,
        grantedByUserId: ctx.userId,
      },
    });
  }

  async revokeMemberAccess(ctx: WorkspaceContext, kbId: string, targetUserId: string) {
    const kb = await this.getKnowledgeBaseById(ctx, kbId);
    const perm = await this.resolveUserPermission(ctx, kb);
    if (!perm.canManage) {
      throw new ForbiddenError('Admin or owner permission is required to revoke members');
    }

    const existing = await prisma.knowledgeBaseMember.findUnique({
      where: { knowledgeBaseId_userId: { knowledgeBaseId: kb.id, userId: targetUserId } },
    });
    if (!existing) {
      throw new NotFoundError('Member not found');
    }

    if (existing.role === 'OWNER') {
      const ownerCount = await prisma.knowledgeBaseMember.count({
        where: { knowledgeBaseId: kb.id, role: 'OWNER' },
      });
      if (ownerCount <= 1) {
        throw new BadRequestError('Cannot remove the last OWNER of a knowledge base');
      }
    }

    await prisma.knowledgeBaseMember.delete({
      where: { id: existing.id },
    });

    return { success: true };
  }

  // ==========================================
  // AGENT ATTACHMENT & ELIGIBILITY
  // ==========================================

  async attachToAgent(
    ctx: WorkspaceContext,
    agentId: string,
    input: {
      knowledgeBaseId: string;
      retrievalConfig?: Record<string, any>;
      isEnabled?: boolean;
      canRead?: boolean;
      canWrite?: boolean;
      priority?: number;
    }
  ) {
    const agent = await prisma.agent.findUnique({ where: { id: agentId } });
    if (!agent || agent.workspaceId !== ctx.workspaceId) {
      throw new NotFoundError(`Agent '${agentId}' not found`);
    }
    if (agent.visibility === 'PERSONAL' && agent.ownerUserId !== ctx.userId) {
      throw new ForbiddenError('Only the owner can modify a personal agent');
    }

    await this.getKnowledgeBaseById(ctx, input.knowledgeBaseId);

    const existing = await prisma.agentKnowledgeBase.findFirst({
      where: { agentId, agentVersionId: null, knowledgeBaseId: input.knowledgeBaseId },
    });

    if (existing) {
      return prisma.agentKnowledgeBase.update({
        where: { id: existing.id },
        data: {
          retrievalConfig: input.retrievalConfig ?? undefined,
          isEnabled: input.isEnabled ?? true,
          ...(input.canRead !== undefined ? { canRead: input.canRead } : {}),
          ...(input.canWrite !== undefined ? { canWrite: input.canWrite } : {}),
          ...(input.priority !== undefined ? { priority: input.priority } : {}),
          grantedByUserId: ctx.userId,
        },
        include: { knowledgeBase: true },
      });
    }

    return prisma.agentKnowledgeBase.create({
      data: {
        agentId,
        knowledgeBaseId: input.knowledgeBaseId,
        retrievalConfig: input.retrievalConfig ?? { topK: 5, scoreThreshold: 0.5 },
        isEnabled: input.isEnabled ?? true,
        canRead: input.canRead ?? true,
        canWrite: input.canWrite ?? false,
        priority: input.priority ?? 0,
        grantedByUserId: ctx.userId,
      },
      include: { knowledgeBase: true },
    });
  }

  async detachFromAgent(ctx: WorkspaceContext, agentId: string, kbId: string) {
    const agent = await prisma.agent.findUnique({ where: { id: agentId } });
    if (!agent || agent.workspaceId !== ctx.workspaceId) {
      throw new NotFoundError(`Agent '${agentId}' not found`);
    }
    if (agent.visibility === 'PERSONAL' && agent.ownerUserId !== ctx.userId) {
      throw new ForbiddenError('Only the owner can modify a personal agent');
    }
    await prisma.agentKnowledgeBase.deleteMany({
      where: { agentId, agentVersionId: null, knowledgeBaseId: kbId },
    });
    return true;
  }

  async listAgentKnowledgeBases(ctx: WorkspaceContext, agentId: string) {
    const agent = await prisma.agent.findUnique({ where: { id: agentId } });
    if (!agent || (!agent.isSystem && agent.workspaceId !== ctx.workspaceId)) {
      throw new NotFoundError(`Agent '${agentId}' not found`);
    }
    return prisma.agentKnowledgeBase.findMany({
      where: { agentId, agentVersionId: null },
      include: { knowledgeBase: true },
      orderBy: { priority: 'desc' },
    });
  }

  async testRetrieval(
    ctx: WorkspaceContext,
    kbId: string,
    input: { query: string; topK?: number; scoreThreshold?: number; metadataFilters?: Record<string, any> }
  ) {
    await this.getKnowledgeBaseById(ctx, kbId);
    const hits = await knowledgeRetrievalService.retrieve({
      query: input.query,
      workspaceId: ctx.workspaceId,
      userId: ctx.userId,
      knowledgeBaseIds: [kbId],
      topK: input.topK ?? 5,
      scoreThreshold: input.scoreThreshold ?? 0.5,
      metadataFilters: input.metadataFilters,
    });
    return { query: input.query, total: hits.length, hits };
  }
}

export const knowledgeBaseService = new KnowledgeBaseService();
export default knowledgeBaseService;

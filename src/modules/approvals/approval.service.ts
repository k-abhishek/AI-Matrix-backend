import crypto from 'crypto';
import prisma from '../../lib/prisma';
import credentialVaultService from '../../lib/vault/credential-vault.service';
import { BadRequestError, NotFoundError } from '../../lib/errors';
import { WorkspaceContext } from '../../middleware/auth';

export type ApprovalAction = 'APPROVE' | 'EDIT_APPROVE' | 'REJECT';

export interface CreateApprovalInput {
  workspaceId: string;
  runId: string;
  conversationId: string;
  agentVersionId?: string | null;
  userId: string;
  toolName: string;
  connectionId?: string | null;
  connectorKey?: string | null;
  schemaHash?: string | null;
  parameters: Record<string, any>;
  isTransientData?: boolean;
  ttlMs?: number;
}

export interface ResolveApprovalDecision {
  action: ApprovalAction;
  editedParameters?: Record<string, any>;
}

export function canonicalizeJson(value: any): any {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map(canonicalizeJson);
  if (typeof value === 'object' && !(value instanceof Date)) {
    const sorted: Record<string, any> = {};
    for (const key of Object.keys(value).sort()) {
      const v = value[key];
      if (v !== undefined) {
        sorted[key] = canonicalizeJson(v);
      }
    }
    return sorted;
  }
  return value;
}

export class ApprovalService {
  private readonly defaultTtlMs = 15 * 60 * 1000;

  computePayloadHash(input: {
    connectionId?: string | null;
    toolName: string;
    schemaHash?: string | null;
    parameters: Record<string, any>;
  }): string {
    const canonical = canonicalizeJson({
      connectionId: input.connectionId || null,
      toolName: input.toolName,
      schemaHash: input.schemaHash || null,
      parameters: input.parameters || {},
    });
    return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
  }

  async createApproval(input: CreateApprovalInput) {
    const params = input.parameters || {};
    const payloadHash = this.computePayloadHash({
      connectionId: input.connectionId,
      toolName: input.toolName,
      schemaHash: input.schemaHash,
      parameters: params,
    });

    const expiresAt = new Date(Date.now() + (input.ttlMs || this.defaultTtlMs));
    const encrypted = input.isTransientData ? credentialVaultService.encrypt(params) : null;

    const approval = await prisma.agentApproval.create({
      data: {
        workspaceId: input.workspaceId,
        runId: input.runId,
        conversationId: input.conversationId,
        agentVersionId: input.agentVersionId || null,
        userId: input.userId,
        toolName: input.toolName,
        connectionId: input.connectionId || null,
        connectorKey: input.connectorKey || null,
        parameters: input.isTransientData ? null : params,
        encryptedParameters: encrypted ? encrypted.encryptedData : null,
        parametersIv: encrypted ? encrypted.iv : null,
        parametersAuthTag: encrypted ? encrypted.authTag : null,
        payloadHash,
        actionSummary: `Execute ${input.toolName}${input.connectorKey ? ` (${input.connectorKey})` : ''}`,
        status: 'PENDING',
        expiresAt,
      } as any,
    });

    return approval;
  }

  decryptStoredParameters(approval: any): Record<string, any> {
    if (approval?.encryptedParameters && approval?.parametersIv && approval?.parametersAuthTag) {
      return credentialVaultService.decrypt({
        encryptedData: approval.encryptedParameters,
        iv: approval.parametersIv,
        authTag: approval.parametersAuthTag,
        keyId: 'v1',
      }) as Record<string, any>;
    }
    return (approval?.parameters as Record<string, any>) || {};
  }

  async expireStaleApprovals(workspaceId?: string): Promise<number> {
    const where: any = {
      status: 'PENDING',
      expiresAt: { lte: new Date() },
    };
    if (workspaceId) where.workspaceId = workspaceId;

    const res = await prisma.agentApproval.updateMany({
      where,
      data: {
        status: 'EXPIRED',
        parameters: null,
        encryptedParameters: null,
        parametersIv: null,
        parametersAuthTag: null,
      } as any,
    });
    return res.count;
  }

  async listPendingApprovals(workspaceId: string, userId?: string) {
    await this.expireStaleApprovals(workspaceId);

    const rows = await prisma.agentApproval.findMany({
      where: {
        workspaceId,
        status: 'PENDING',
        ...(userId ? { userId } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });

    return rows.map((row: any) => ({
      id: row.id,
      workspaceId: row.workspaceId,
      runId: row.runId,
      conversationId: row.conversationId,
      agentVersionId: row.agentVersionId,
      userId: row.userId,
      toolName: row.toolName,
      connectionId: row.connectionId,
      connectorKey: row.connectorKey,
      actionSummary: row.actionSummary,
      parameters: this.decryptStoredParameters(row),
      payloadHash: row.payloadHash,
      status: row.status,
      expiresAt: row.expiresAt,
      createdAt: row.createdAt,
    }));
  }

  async resolveApproval(
    ctx: WorkspaceContext,
    approvalId: string,
    decision: ResolveApprovalDecision
  ) {
    await this.expireStaleApprovals(ctx.workspaceId);

    const existing = (await prisma.agentApproval.findUnique({
      where: { id: approvalId },
    })) as any;

    if (!existing || existing.workspaceId !== ctx.workspaceId) {
      throw new NotFoundError(`Approval '${approvalId}' not found in this workspace`);
    }
    if (existing.status !== 'PENDING') {
      throw new BadRequestError(`Approval '${approvalId}' is already ${existing.status}`);
    }

    const approved = decision.action !== 'REJECT';
    let effectiveParameters = this.decryptStoredParameters(existing);
    let expectedPayloadHash = existing.payloadHash as string | undefined;

    if (decision.action === 'EDIT_APPROVE') {
      if (!decision.editedParameters || typeof decision.editedParameters !== 'object') {
        throw new BadRequestError('editedParameters object is required for EDIT_APPROVE');
      }
      effectiveParameters = decision.editedParameters;
      expectedPayloadHash = this.computePayloadHash({
        connectionId: existing.connectionId,
        toolName: existing.toolName,
        parameters: effectiveParameters,
      });
    }

    const isTransient = Boolean(existing.encryptedParameters);
    const reEncrypted =
      approved && isTransient ? credentialVaultService.encrypt(effectiveParameters) : null;

    const updateResult = await prisma.agentApproval.updateMany({
      where: {
        id: approvalId,
        workspaceId: ctx.workspaceId,
        status: 'PENDING',
        expiresAt: { gt: new Date() },
      },
      data: {
        status: approved ? 'APPROVED' : 'REJECTED',
        resolvedByUserId: ctx.userId,
        resolvedAt: new Date(),
        payloadHash: expectedPayloadHash,
        parameters: approved && !isTransient ? effectiveParameters : null,
        encryptedParameters: reEncrypted ? reEncrypted.encryptedData : null,
        parametersIv: reEncrypted ? reEncrypted.iv : null,
        parametersAuthTag: reEncrypted ? reEncrypted.authTag : null,
      } as any,
    });

    if (updateResult.count === 0) {
      throw new BadRequestError(`Approval '${approvalId}' could not be resolved (already resolved or expired)`);
    }

    const updated = await prisma.agentApproval.findUnique({ where: { id: approvalId } });
    if (!updated) {
      throw new NotFoundError(`Approval '${approvalId}' not found after update`);
    }

    return {
      approval: updated,
      approved,
      effectiveParameters,
      expectedPayloadHash,
    };
  }

  /**
   * Verifies payload integrity before executing an approved tool call and immediately
   * purges temporary parameter drafts from PostgreSQL.
   */
  async verifyAndConsumeApproval(params: {
    approvalId: string;
    workspaceId: string;
    toolName: string;
    actualParameters: Record<string, any>;
    connectionId?: string | null;
  }): Promise<Record<string, any>> {
    const approval = (await prisma.agentApproval.findUnique({
      where: { id: params.approvalId },
    })) as any;

    if (!approval || approval.workspaceId !== params.workspaceId) {
      throw new NotFoundError(`Approval '${params.approvalId}' not found`);
    }
    if (approval.status !== 'APPROVED') {
      throw new BadRequestError(`Approval '${params.approvalId}' is not APPROVED (status: ${approval.status})`);
    }

    const storedParams = this.decryptStoredParameters(approval);
    const actualHash = this.computePayloadHash({
      connectionId: approval.connectionId ?? params.connectionId ?? null,
      toolName: approval.toolName,
      parameters: storedParams,
    });

    if (approval.payloadHash && approval.payloadHash !== actualHash) {
      throw new BadRequestError('Approval payload integrity check failed: parameters were tampered with.');
    }

    // Purge temporary parameter draft immediately after consumption
    await prisma.agentApproval
      .update({
        where: { id: params.approvalId },
        data: {
          parameters: null,
          encryptedParameters: null,
          parametersIv: null,
          parametersAuthTag: null,
        } as any,
      })
      .catch(() => {});

    return storedParams;
  }

  /**
   * Expires any stale approvals and returns current status snapshots for the given IDs.
   */
  async getApprovalsByIds(
    ids: string[],
    workspaceId?: string
  ): Promise<Array<{ id: string; conversationId: string; status: string; resolvedAt: Date | null; expiresAt: Date }>> {
    if (ids.length === 0) return [];
    await this.expireStaleApprovals(workspaceId);
    return prisma.agentApproval.findMany({
      where: {
        id: { in: ids },
        ...(workspaceId ? { workspaceId } : {}),
      },
      select: {
        id: true,
        conversationId: true,
        status: true,
        resolvedAt: true,
        expiresAt: true,
      },
    }) as any;
  }

  /**
   * Expires stale approvals and returns the latest status snapshot for a single approval.
   */
  async getApprovalSnapshot(
    approvalId: string,
    workspaceId?: string
  ): Promise<{ id: string; workspaceId: string; conversationId: string; status: string; resolvedAt: Date | null; expiresAt: Date } | null> {
    await this.expireStaleApprovals(workspaceId);
    const row = (await prisma.agentApproval.findUnique({
      where: { id: approvalId },
      select: {
        id: true,
        workspaceId: true,
        conversationId: true,
        status: true,
        resolvedAt: true,
        expiresAt: true,
      },
    })) as any;
    if (!row || (workspaceId && row.workspaceId !== workspaceId)) {
      return null;
    }
    return row;
  }
}

export const approvalService = new ApprovalService();
export default approvalService;

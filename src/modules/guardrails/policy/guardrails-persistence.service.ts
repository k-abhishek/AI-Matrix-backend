import crypto from 'crypto';
import prisma from '../../../lib/prisma';
import credentialVaultService from '../../../lib/vault/credential-vault.service';
import {
  GuardrailPolicyConfig,
  PublicWorkspaceGuardrailsConfig,
  ToolOperationType,
} from '../../../types/guardrails.types';
import { DEFAULT_GUARDRAIL_POLICY } from './policy-engine.service';
import { ForbiddenError, NotFoundError } from '../../../lib/errors';

export interface UpsertGuardrailPolicyInput {
  workspaceId: string;
  agentId?: string | null;
  createdByUserId?: string;
  policy: Partial<GuardrailPolicyConfig>;
  approvalRequiredTools?: string[];
}

export interface UpsertProviderConfigInput {
  workspaceId: string;
  providerKey: string;
  updatedByUserId?: string;
  enabled?: boolean;
  endpoint?: string | null;
  apiKey?: string | null;
  apiVersion?: string | null;
  timeoutMs?: number;
  cacheEnabled?: boolean;
  cacheTtlMs?: number;
}

export class GuardrailsPersistenceService {
  /**
   * Resolves the active policy for (workspaceId, agentId), falling back to
   * workspace-level policy, then DEFAULT_GUARDRAIL_POLICY.
   */
  async getActivePolicy(
    workspaceId: string,
    agentId?: string
  ): Promise<GuardrailPolicyConfig & { version?: number; approvalRequiredTools?: string[] }> {
    if (!prisma.guardrailPolicy?.findFirst) {
      return { ...DEFAULT_GUARDRAIL_POLICY };
    }

    if (agentId) {
      const agentPolicy = await prisma.guardrailPolicy.findFirst({
        where: { workspaceId, agentId, isActive: true },
        orderBy: { version: 'desc' },
      });
      if (agentPolicy) {
        return this.mapPolicyRecord(agentPolicy);
      }
    }

    const wsPolicy = await prisma.guardrailPolicy.findFirst({
      where: { workspaceId, agentId: null, isActive: true },
      orderBy: { version: 'desc' },
    });
    if (wsPolicy) {
      return this.mapPolicyRecord(wsPolicy);
    }

    return { ...DEFAULT_GUARDRAIL_POLICY };
  }

  /**
   * Creates a new versioned GuardrailPolicy and deactivates previous active versions
   * for the same (workspaceId, agentId) scope.
   */
  async upsertPolicyVersion(input: UpsertGuardrailPolicyInput) {
    const agentId = input.agentId || null;
    const current = await this.getActivePolicy(input.workspaceId, agentId || undefined);

    const latest = await prisma.guardrailPolicy.findFirst({
      where: { workspaceId: input.workspaceId, agentId },
      orderBy: { version: 'desc' },
      select: { version: true },
    });
    const nextVersion = (latest?.version ?? 0) + 1;

    const merged: GuardrailPolicyConfig = {
      ...current,
      ...input.policy,
    };

    return prisma.$transaction(async (tx) => {
      await tx.guardrailPolicy.updateMany({
        where: { workspaceId: input.workspaceId, agentId, isActive: true },
        data: { isActive: false },
      });

      return tx.guardrailPolicy.create({
        data: {
          workspaceId: input.workspaceId,
          agentId,
          version: nextVersion,
          isActive: true,
          enabled: merged.enabled,
          mode: merged.mode,
          blockThreshold: merged.blockThreshold,
          approvalThreshold: merged.approvalThreshold,
          failClosedOnProviderError: merged.failClosedOnProviderError,
          failClosedOnPrivilegedOps: merged.failClosedOnPrivilegedOps,
          enableAzurePromptShields: merged.enableAzurePromptShields,
          enableSemanticClassifier: merged.enableSemanticClassifier,
          providerTimeoutMs: merged.providerTimeoutMs,
          blockedCategories: merged.blockedCategories,
          approvalRequiredTools: input.approvalRequiredTools ?? current.approvalRequiredTools ?? [],
          createdByUserId: input.createdByUserId,
        },
      });
    });
  }

  async listPolicyVersions(workspaceId: string, agentId?: string) {
    return prisma.guardrailPolicy.findMany({
      where: { workspaceId, ...(agentId !== undefined ? { agentId: agentId || null } : {}) },
      orderBy: [{ agentId: 'asc' }, { version: 'desc' }],
    });
  }

  /**
   * Stores SecurityProviderConfig with AES-256-GCM encrypted API key via CredentialVaultService.
   * Never returns plaintext API keys.
   */
  async upsertProviderConfig(input: UpsertProviderConfigInput) {
    const existing = await prisma.securityProviderConfig.findUnique({
      where: {
        workspaceId_providerKey: {
          workspaceId: input.workspaceId,
          providerKey: input.providerKey,
        },
      },
    });

    let encryptedApiKey = existing?.encryptedApiKey ?? null;
    let apiKeyIv = existing?.apiKeyIv ?? null;
    let apiKeyAuthTag = existing?.apiKeyAuthTag ?? null;
    let keyId = existing?.keyId ?? 'v1';

    if (input.apiKey === null) {
      encryptedApiKey = null;
      apiKeyIv = null;
      apiKeyAuthTag = null;
    } else if (typeof input.apiKey === 'string' && input.apiKey.trim()) {
      const enc = credentialVaultService.encrypt(input.apiKey.trim());
      encryptedApiKey = enc.encryptedData;
      apiKeyIv = enc.iv;
      apiKeyAuthTag = enc.authTag;
      keyId = enc.keyId;
    }

    const record = await prisma.securityProviderConfig.upsert({
      where: {
        workspaceId_providerKey: {
          workspaceId: input.workspaceId,
          providerKey: input.providerKey,
        },
      },
      update: {
        enabled: input.enabled ?? existing?.enabled ?? true,
        endpoint:
          input.endpoint === null ? null : input.endpoint?.trim() || existing?.endpoint || null,
        encryptedApiKey,
        apiKeyIv,
        apiKeyAuthTag,
        keyId,
        apiVersion:
          input.apiVersion === null
            ? null
            : input.apiVersion?.trim() || existing?.apiVersion || '2024-09-01',
        timeoutMs: input.timeoutMs ?? existing?.timeoutMs ?? 3000,
        cacheEnabled: input.cacheEnabled ?? existing?.cacheEnabled ?? true,
        cacheTtlMs: input.cacheTtlMs ?? existing?.cacheTtlMs ?? 300000,
        updatedByUserId: input.updatedByUserId,
      },
      create: {
        workspaceId: input.workspaceId,
        providerKey: input.providerKey,
        enabled: input.enabled ?? true,
        endpoint: input.endpoint?.trim() || null,
        encryptedApiKey,
        apiKeyIv,
        apiKeyAuthTag,
        keyId,
        apiVersion: input.apiVersion?.trim() || '2024-09-01',
        timeoutMs: input.timeoutMs ?? 3000,
        cacheEnabled: input.cacheEnabled ?? true,
        cacheTtlMs: input.cacheTtlMs ?? 300000,
        updatedByUserId: input.updatedByUserId,
      },
    });

    return this.maskProviderConfig(record);
  }

  async getPublicWorkspaceConfig(workspaceId: string): Promise<PublicWorkspaceGuardrailsConfig> {
    const policy = await this.getActivePolicy(workspaceId);
    const azure = prisma.securityProviderConfig?.findUnique
      ? await prisma.securityProviderConfig.findUnique({
          where: {
            workspaceId_providerKey: {
              workspaceId,
              providerKey: 'azure-prompt-shields',
            },
          },
        })
      : null;

    return {
      workspaceId,
      policy,
      azureEndpoint: azure?.endpoint || process.env.AZURE_CONTENT_SAFETY_ENDPOINT || undefined,
      hasAzureApiKey: Boolean(azure?.encryptedApiKey || process.env.AZURE_CONTENT_SAFETY_KEY),
      azureApiVersion: azure?.apiVersion || '2024-09-01',
      cacheEnabled: azure?.cacheEnabled ?? true,
      cacheTtlMs: azure?.cacheTtlMs ?? 300000,
      semanticTimeoutMs: 4000,
      updatedAt: azure?.updatedAt || new Date(),
    };
  }

  async createToolApproval(input: {
    workspaceId: string;
    userId: string;
    agentId?: string;
    runId?: string;
    chatId?: string;
    toolName: string;
    operation: ToolOperationType;
    connectionId?: string;
    parameters: Record<string, any>;
    reason?: string;
    ttlMs?: number;
  }) {
    const parametersHash = crypto
      .createHash('sha256')
      .update(JSON.stringify(input.parameters || {}))
      .digest('hex');
    const enc = credentialVaultService.encrypt(input.parameters || {});
    const expiresAt = new Date(Date.now() + (input.ttlMs ?? 15 * 60 * 1000));

    return prisma.toolApproval.create({
      data: {
        workspaceId: input.workspaceId,
        userId: input.userId,
        agentId: input.agentId,
        runId: input.runId,
        chatId: input.chatId,
        toolName: input.toolName,
        operation: input.operation,
        connectionId: input.connectionId,
        parametersHash,
        encryptedParameters: enc.encryptedData,
        parametersIv: enc.iv,
        parametersAuthTag: enc.authTag,
        status: 'PENDING',
        reason: input.reason,
        expiresAt,
      },
    });
  }

  async resolveToolApproval(
    workspaceId: string,
    approvalId: string,
    reviewerUserId: string,
    approved: boolean
  ) {
    const approval = await prisma.toolApproval.findFirst({
      where: { id: approvalId, workspaceId },
    });
    if (!approval) {
      throw new NotFoundError(`ToolApproval '${approvalId}' not found in workspace`);
    }
    if (approval.status !== 'PENDING') {
      throw new ForbiddenError(`ToolApproval '${approvalId}' is already ${approval.status}`);
    }
    if (approval.expiresAt <= new Date()) {
      await prisma.toolApproval.update({
        where: { id: approvalId },
        data: { status: 'EXPIRED' },
      });
      throw new ForbiddenError(`ToolApproval '${approvalId}' has expired`);
    }

    return prisma.toolApproval.update({
      where: { id: approvalId },
      data: {
        status: approved ? 'APPROVED' : 'REJECTED',
        reviewedByUserId: reviewerUserId,
        reviewedAt: new Date(),
      },
    });
  }

  async listToolApprovals(workspaceId: string, status?: string, limit = 50) {
    return prisma.toolApproval.findMany({
      where: { workspaceId, ...(status ? { status } : {}) },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
  }

  private maskProviderConfig(record: any) {
    return {
      id: record.id,
      workspaceId: record.workspaceId,
      providerKey: record.providerKey,
      enabled: record.enabled,
      endpoint: record.endpoint,
      hasApiKey: Boolean(record.encryptedApiKey),
      apiVersion: record.apiVersion,
      timeoutMs: record.timeoutMs,
      cacheEnabled: record.cacheEnabled,
      cacheTtlMs: record.cacheTtlMs,
      updatedAt: record.updatedAt,
    };
  }

  private mapPolicyRecord(record: any): GuardrailPolicyConfig & {
    version: number;
    approvalRequiredTools: string[];
  } {
    return {
      version: record.version,
      enabled: record.enabled,
      mode: record.mode as any,
      blockThreshold: record.blockThreshold as any,
      approvalThreshold: record.approvalThreshold as any,
      failClosedOnProviderError: record.failClosedOnProviderError,
      failClosedOnPrivilegedOps: record.failClosedOnPrivilegedOps,
      enableAzurePromptShields: record.enableAzurePromptShields,
      enableSemanticClassifier: record.enableSemanticClassifier,
      providerTimeoutMs: record.providerTimeoutMs,
      blockedCategories: (record.blockedCategories || []) as any,
      approvalRequiredTools: record.approvalRequiredTools || [],
    };
  }
}

export const guardrailsPersistenceService = new GuardrailsPersistenceService();
export default guardrailsPersistenceService;

import { FastifyReply, FastifyRequest } from 'fastify';
import { getWorkspaceContext } from '../../middleware/auth';
import guardrailsPersistenceService from './policy/guardrails-persistence.service';
import workspaceProviderConfigService from './policy/workspace-provider-config.service';
import securityAuditService from './audit/security-audit.service';
import scanCacheService from './detection/scan-cache.service';
import { GuardrailPolicyConfig } from '../../types/guardrails.types';

export class GuardrailsController {
  async getConfig(req: FastifyRequest, reply: FastifyReply) {
    const { workspaceId } = getWorkspaceContext(req);
    try {
      const config = await guardrailsPersistenceService.getPublicWorkspaceConfig(workspaceId);
      return reply.status(200).send({ success: true, data: config });
    } catch {
      const fallback = workspaceProviderConfigService.getPublicConfig(workspaceId);
      return reply.status(200).send({ success: true, data: fallback });
    }
  }

  async upsertPolicy(
    req: FastifyRequest<{
      Body: {
        agentId?: string | null;
        policy: Partial<GuardrailPolicyConfig>;
        approvalRequiredTools?: string[];
      };
    }>,
    reply: FastifyReply
  ) {
    const { workspaceId, userId } = getWorkspaceContext(req);
    const { agentId, policy = {}, approvalRequiredTools } = req.body || {};

    if (!agentId) {
      workspaceProviderConfigService.upsertConfig(workspaceId, { policy });
    }

    try {
      const created = await guardrailsPersistenceService.upsertPolicyVersion({
        workspaceId,
        agentId,
        createdByUserId: userId,
        policy,
        approvalRequiredTools,
      });
      return reply.status(200).send({ success: true, data: created });
    } catch {
      const fallback = workspaceProviderConfigService.getPublicConfig(workspaceId);
      return reply.status(200).send({ success: true, data: fallback });
    }
  }

  async listPolicies(
    req: FastifyRequest<{ Querystring: { agentId?: string } }>,
    reply: FastifyReply
  ) {
    const { workspaceId } = getWorkspaceContext(req);
    const { agentId } = req.query || {};
    const policies = await guardrailsPersistenceService.listPolicyVersions(workspaceId, agentId);
    return reply.status(200).send({ success: true, data: policies });
  }

  async upsertProviderConfig(
    req: FastifyRequest<{
      Params: { providerKey: string };
      Body: {
        enabled?: boolean;
        endpoint?: string | null;
        apiKey?: string | null;
        apiVersion?: string | null;
        timeoutMs?: number;
        cacheEnabled?: boolean;
        cacheTtlMs?: number;
      };
    }>,
    reply: FastifyReply
  ) {
    const { workspaceId, userId } = getWorkspaceContext(req);
    const { providerKey } = req.params;
    const body = req.body || {};

    if (providerKey === 'azure-prompt-shields') {
      workspaceProviderConfigService.upsertConfig(workspaceId, {
        azureEndpoint: body.endpoint,
        azureApiKey: body.apiKey,
        azureApiVersion: body.apiVersion,
        cacheEnabled: body.cacheEnabled,
        cacheTtlMs: body.cacheTtlMs,
      });
    }

    const masked = await guardrailsPersistenceService.upsertProviderConfig({
      workspaceId,
      providerKey,
      updatedByUserId: userId,
      ...body,
    });

    // Never return plaintext API keys
    return reply.status(200).send({ success: true, data: masked });
  }

  async listEvents(
    req: FastifyRequest<{ Querystring: { limit?: string } }>,
    reply: FastifyReply
  ) {
    const { workspaceId } = getWorkspaceContext(req);
    const limit = Math.min(200, Math.max(1, Number(req.query?.limit || 50)));
    const events = await securityAuditService.listEvents(workspaceId, limit);
    return reply.status(200).send({ success: true, data: events });
  }

  async getStats(req: FastifyRequest, reply: FastifyReply) {
    const { workspaceId } = getWorkspaceContext(req);
    const stats = await securityAuditService.getWorkspaceStats(workspaceId);
    return reply.status(200).send({
      success: true,
      data: {
        ...stats,
        cache: scanCacheService.getStats(),
      },
    });
  }

  async listApprovals(
    req: FastifyRequest<{ Querystring: { status?: string; limit?: string } }>,
    reply: FastifyReply
  ) {
    const { workspaceId } = getWorkspaceContext(req);
    const limit = Math.min(100, Math.max(1, Number(req.query?.limit || 50)));
    const approvals = await guardrailsPersistenceService.listToolApprovals(
      workspaceId,
      req.query?.status,
      limit
    );
    return reply.status(200).send({ success: true, data: approvals });
  }

  async resolveApproval(
    req: FastifyRequest<{
      Params: { approvalId: string };
      Body: { approved: boolean };
    }>,
    reply: FastifyReply
  ) {
    const { workspaceId, userId } = getWorkspaceContext(req);
    const { approvalId } = req.params;
    const approved = Boolean(req.body?.approved);
    const resolved = await guardrailsPersistenceService.resolveToolApproval(
      workspaceId,
      approvalId,
      userId,
      approved
    );
    return reply.status(200).send({ success: true, data: resolved });
  }
}

export const guardrailsController = new GuardrailsController();
export default guardrailsController;

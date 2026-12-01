import { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { requireAuth, getWorkspaceContext } from '../middleware/auth';
import approvalService from '../modules/approvals/approval.service';
import agentRuntimeService from '../modules/runtime/agent-runtime.service';

const resolveSchema = z.object({
  action: z.enum(['APPROVE', 'EDIT_APPROVE', 'REJECT']).optional(),
  approved: z.boolean().optional(),
  editedParameters: z.record(z.string(), z.any()).optional(),
});

const approvalRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.addHook('preHandler', requireAuth);

  /**
   * GET /api/approvals
   * Lists pending HITL approvals for the current workspace/user.
   */
  fastify.get(
    '/',
    {
      schema: {
        tags: ['Approvals'],
        summary: 'List pending HITL approvals',
      },
    },
    async (req, reply) => {
      const ctx = getWorkspaceContext(req);
      const approvals = await approvalService.listPendingApprovals(ctx.workspaceId, ctx.userId);
      return reply.status(200).send({ success: true, data: approvals });
    }
  );

  /**
   * POST /api/approvals/:approvalId/resolve
   * Resolves a pending HITL approval (APPROVE, EDIT_APPROVE, or REJECT) without SSE streaming.
   */
  fastify.post<{ Params: { approvalId: string } }>(
    '/:approvalId/resolve',
    {
      schema: {
        tags: ['Approvals'],
        summary: 'Resolve a pending HITL approval',
      },
    },
    async (req, reply) => {
      const body = resolveSchema.parse(req.body || {});
      const ctx = getWorkspaceContext(req);
      const action = body.action || (body.approved ? 'APPROVE' : 'REJECT');
      const result = await agentRuntimeService.resolveApproval(ctx, req.params.approvalId, {
        action,
        editedParameters: body.editedParameters,
      });
      return reply.status(200).send({ success: true, data: result.approval });
    }
  );
};

export default approvalRoutes;

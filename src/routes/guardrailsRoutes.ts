import { FastifyPluginAsync } from 'fastify';
import {
  requireAuth,
  requireWorkspaceRole,
  WORKSPACE_ADMIN_ROLES,
} from '../middleware/auth';
import guardrailsController from '../modules/guardrails/guardrails.controller';

const guardrailsRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.addHook('preHandler', requireAuth);

  fastify.get('/config', (req, reply) => guardrailsController.getConfig(req, reply));
  fastify.get('/policies', (req: any, reply) => guardrailsController.listPolicies(req, reply));
  fastify.get('/events', (req: any, reply) => guardrailsController.listEvents(req, reply));
  fastify.get('/stats', (req, reply) => guardrailsController.getStats(req, reply));
  fastify.get('/approvals', (req: any, reply) => guardrailsController.listApprovals(req, reply));

  // Admin-only mutations for workspace security policy, provider credentials, and approvals
  fastify.put(
    '/policy',
    { preHandler: requireWorkspaceRole(WORKSPACE_ADMIN_ROLES) },
    (req: any, reply) => guardrailsController.upsertPolicy(req, reply)
  );
  fastify.put(
    '/providers/:providerKey',
    { preHandler: requireWorkspaceRole(WORKSPACE_ADMIN_ROLES) },
    (req: any, reply) => guardrailsController.upsertProviderConfig(req, reply)
  );
  fastify.post(
    '/approvals/:approvalId/resolve',
    { preHandler: requireWorkspaceRole(WORKSPACE_ADMIN_ROLES) },
    (req: any, reply) => guardrailsController.resolveApproval(req, reply)
  );
};

export default guardrailsRoutes;

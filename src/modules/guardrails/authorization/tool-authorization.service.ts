import prisma from '../../../lib/prisma';
import logger from '../../../lib/logger';
import {
  ToolAuthorizationDecision,
  ToolAuthorizationRequest,
  ToolOperationType,
} from '../../../types/guardrails.types';
import guardrailsOrchestrator from '../guardrails.orchestrator';
import securityAuditService from '../audit/security-audit.service';

export function inferToolOperation(toolName: string): ToolOperationType {
  const lower = toolName.toLowerCase();
  if (/^(delete|remove|destroy|drop|purge|revoke)/.test(lower)) return 'DELETE';
  if (/^(create|send|post|draft|write|reply|compose|update|edit|append|put|patch|set)/.test(lower)) {
    return 'WRITE';
  }
  if (/^(search|find|query|list|get|fetch|read|lookup|browse|inspect|load_skill)/.test(lower)) {
    return 'READ';
  }
  return 'EXECUTE';
}

export class ToolAuthorizationService {
  /**
   * Centralized, server-side tool authorization gate.
   * Independent of LLM output; fails closed for privileged operations.
   */
  async authorizeToolExecution(
    req: ToolAuthorizationRequest
  ): Promise<ToolAuthorizationDecision> {
    const operation = req.operation || inferToolOperation(req.toolName);
    const isPrivileged = operation !== 'READ';

    // 1. Workspace membership check (fail closed)
    if (!req.workspaceId || !req.workspaceId.trim()) {
      return {
        authorized: false,
        operation,
        reason: 'Authorization denied: missing workspaceId',
      };
    }

    // 2. Allowed tool allowlist check
    if (req.allowedToolNames && !req.allowedToolNames.has(req.toolName)) {
      return {
        authorized: false,
        operation,
        reason: `Permission denied: tool '${req.toolName}' is not granted to this agent`,
      };
    }

    // 3. Agent permission check
    if (req.agentId && req.agentId !== 'default-assistant' && prisma.agent?.findUnique) {
      const agent = await prisma.agent.findUnique({
        where: { id: req.agentId },
        select: { id: true, workspaceId: true, isSystem: true, visibility: true, ownerUserId: true },
      });
      if (agent) {
        if (!agent.isSystem && agent.workspaceId !== req.workspaceId) {
          return {
            authorized: false,
            operation,
            reason: `Permission denied: agent '${req.agentId}' does not belong to workspace`,
          };
        }
        if (
          !agent.isSystem &&
          agent.visibility === 'PERSONAL' &&
          req.userId &&
          agent.ownerUserId !== req.userId
        ) {
          return {
            authorized: false,
            operation,
            reason: `Permission denied: personal agent '${req.agentId}' is restricted to its owner`,
          };
        }
      }
    }

    // 4. Connection workspace & ConnectorPermission check
    if (req.connectionId && prisma.connectorConnection?.findFirst) {
      const conn = await prisma.connectorConnection.findFirst({
        where: { id: req.connectionId, workspaceId: req.workspaceId },
        select: { id: true, status: true },
      });
      if (!conn) {
        return {
          authorized: false,
          operation,
          reason: `Permission denied: connection '${req.connectionId}' not found in workspace`,
        };
      }
      if (conn.status && conn.status !== 'CONNECTED') {
        return {
          authorized: false,
          operation,
          reason: `Permission denied: connection '${req.connectionId}' is ${conn.status}`,
        };
      }

      if (prisma.connectorPermission?.findMany) {
        const permissions = await prisma.connectorPermission.findMany({
          where: { connectionId: req.connectionId, workspaceId: req.workspaceId },
        });
        if (permissions.length > 0) {
          const allowed = permissions.some((p: any) => {
            if (!p.canExecute) return false;
            const userMatches = !p.userId || p.userId === req.userId;
            const roleMatches = !p.role || p.role === req.orgRole;
            return userMatches && roleMatches;
          });
          if (!allowed) {
            return {
              authorized: false,
              operation,
              reason: `Permission denied: insufficient connector permissions for '${req.toolName}'`,
            };
          }
        }
      }
    }

    // 5. Connector OAuth scope check (fail closed when scopes are specified)
    if (req.requiredOAuthScopes && req.requiredOAuthScopes.length > 0) {
      const granted = new Set(req.grantedOAuthScopes || []);
      const missing = req.requiredOAuthScopes.filter((s) => !granted.has(s));
      if (missing.length > 0) {
        return {
          authorized: false,
          operation,
          reason: `OAuth scope check failed: missing required scope(s) [${missing.join(', ')}]`,
        };
      }
    }

    // 6. Argument validation via GuardrailsOrchestrator (injection, SSRF, exfiltration)
    const serializedArgs = JSON.stringify(req.parameters || {});
    const argScan = await guardrailsOrchestrator.evaluate({
      userPrompt: serializedArgs,
      context: {
        workspaceId: req.workspaceId,
        userId: req.userId,
        agentId: req.agentId,
        runId: req.runId,
        chatId: req.chatId,
        stage: 'TOOL_CALL',
        toolName: req.toolName,
        isPrivilegedOperation: isPrivileged,
      },
    });

    if (argScan.action === 'BLOCK') {
      return {
        authorized: false,
        operation,
        reason: argScan.reason || `Tool arguments blocked by security policy for '${req.toolName}'`,
      };
    }

    // 7. Approval requirement check (explicit or guardrail-triggered)
    const needsApproval =
      Boolean(req.requiresApproval) || argScan.action === 'REQUIRE_APPROVAL';
    if (needsApproval && !req.approvalConfirmed) {
      return {
        authorized: false,
        requiresApproval: true,
        operation,
        reason:
          argScan.reason ||
          `Tool '${req.toolName}' (${operation}) requires human approval before execution`,
      };
    }

    logger.debug(
      `[ToolAuth] Authorized tool='${req.toolName}' op=${operation} workspace=${req.workspaceId} agent=${req.agentId || 'none'}`
    );

    return {
      authorized: true,
      operation,
      sanitizedParameters: securityAuditService.redactMetadata(req.parameters) as any,
    };
  }
}

export const toolAuthorizationService = new ToolAuthorizationService();
export default toolAuthorizationService;

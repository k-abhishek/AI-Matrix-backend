import prisma from '../../../lib/prisma';
import {
  AgentMessageValidationInput,
  AgentMessageValidationResult,
} from '../../../types/guardrails.types';
import guardrailsOrchestrator from '../guardrails.orchestrator';

export class AgentMessageGuardService {
  /**
   * Validates agent-to-agent messages:
   * - Verifies workspace isolation (both agents must belong to the same workspace or be system agents)
   * - Scans message payload for indirect injection, privilege escalation, or exfiltration
   */
  async validateMessage(
    input: AgentMessageValidationInput
  ): Promise<AgentMessageValidationResult> {
    if (!input.workspaceId || !input.fromAgentId || !input.toAgentId) {
      return {
        allowed: false,
        reason: 'Missing workspaceId, fromAgentId, or toAgentId for agent message validation',
        riskLevel: 'HIGH',
      };
    }

    if (prisma.agent?.findUnique) {
      const [fromAgent, toAgent] = await Promise.all([
        prisma.agent.findUnique({
          where: { id: input.fromAgentId },
          select: { id: true, workspaceId: true, isSystem: true },
        }),
        prisma.agent.findUnique({
          where: { id: input.toAgentId },
          select: { id: true, workspaceId: true, isSystem: true },
        }),
      ]);

      if (fromAgent && !fromAgent.isSystem && fromAgent.workspaceId !== input.workspaceId) {
        return {
          allowed: false,
          reason: `Cross-workspace agent communication denied for sender '${input.fromAgentId}'`,
          riskLevel: 'CRITICAL',
        };
      }

      if (toAgent && !toAgent.isSystem && toAgent.workspaceId !== input.workspaceId) {
        return {
          allowed: false,
          reason: `Cross-workspace agent communication denied for recipient '${input.toAgentId}'`,
          riskLevel: 'CRITICAL',
        };
      }
    }

    const scan = await guardrailsOrchestrator.evaluate({
      documents: [input.message],
      context: {
        workspaceId: input.workspaceId,
        userId: input.userId,
        agentId: input.toAgentId,
        stage: 'AGENT_MESSAGE',
        trustLevel: 'AGENT_MESSAGE',
        metadata: {
          fromAgentId: input.fromAgentId,
          toAgentId: input.toAgentId,
        },
      },
    });

    if (!scan.allowed) {
      return {
        allowed: false,
        sanitizedMessage: scan.sanitizedText,
        reason: scan.reason || 'Agent-to-agent message blocked by security guardrails',
        riskLevel: scan.risk.riskLevel,
      };
    }

    return {
      allowed: true,
      riskLevel: scan.risk.riskLevel,
    };
  }
}

export const agentMessageGuardService = new AgentMessageGuardService();
export default agentMessageGuardService;

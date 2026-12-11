import {
  GuardrailPolicyConfig,
  PolicyDecision,
  ProviderScanResult,
  RiskAssessment,
  ScanContext,
} from '../../../types/guardrails.types';
import { riskLevelToRank } from './risk-assessment.service';

export const DEFAULT_GUARDRAIL_POLICY: GuardrailPolicyConfig = {
  enabled: true,
  mode: 'HYBRID',
  blockThreshold: 'HIGH',
  approvalThreshold: 'MEDIUM',
  failClosedOnProviderError: false,
  failClosedOnPrivilegedOps: true,
  enableAzurePromptShields: true,
  enableSemanticClassifier: false,
  providerTimeoutMs: 3000,
  blockedCategories: [
    'DIRECT_INJECTION',
    'INDIRECT_INJECTION',
    'JAILBREAK',
    'PRIVILEGE_ESCALATION',
    'DATA_EXFILTRATION',
    'UNICODE_ENCODING_ATTACK',
    'MALICIOUS_EXTERNAL_CONTENT',
  ],
};

export class PolicyEngineService {
  evaluate(
    policy: GuardrailPolicyConfig,
    risk: RiskAssessment,
    context: ScanContext,
    providerResults: ProviderScanResult[]
  ): PolicyDecision {
    if (!policy.enabled) {
      return { allowed: true, action: 'ALLOW' };
    }

    // Fail-closed check when providers fail on privileged operations or strict policy
    const failedRequiredProviders = providerResults.filter(
      (r) => r.executed && !r.healthy
    );
    if (failedRequiredProviders.length > 0) {
      if (
        (context.isPrivilegedOperation && policy.failClosedOnPrivilegedOps) ||
        policy.failClosedOnProviderError
      ) {
        return {
          allowed: false,
          action: 'BLOCK',
          reason: `Guardrail check failed closed due to unhealthy detection provider(s): ${failedRequiredProviders
            .map((p) => p.provider)
            .join(', ')}`,
        };
      }
    }

    const blockedSet = new Set(policy.blockedCategories);
    const hasBlockedCategory = risk.categories.some((c) => blockedSet.has(c));

    if (
      hasBlockedCategory &&
      riskLevelToRank(risk.riskLevel) >= riskLevelToRank(policy.blockThreshold)
    ) {
      // For retrieved context or tool outputs, prefer SANITIZE if not CRITICAL, or BLOCK for input/tool calls
      if (
        (context.stage === 'RETRIEVED_CONTEXT' || context.stage === 'TOOL_OUTPUT') &&
        risk.riskLevel !== 'CRITICAL'
      ) {
        return {
          allowed: false,
          action: 'SANITIZE',
          reason: `Untrusted content flagged for ${risk.categories.join(', ')} (${risk.riskLevel})`,
        };
      }

      return {
        allowed: false,
        action: 'BLOCK',
        reason: `Blocked by guardrail policy (${risk.riskLevel}): ${risk.categories.join(', ')}`,
      };
    }

    if (
      riskLevelToRank(risk.riskLevel) >= riskLevelToRank(policy.approvalThreshold) &&
      (context.stage === 'TOOL_CALL' || context.isPrivilegedOperation)
    ) {
      return {
        allowed: false,
        action: 'REQUIRE_APPROVAL',
        reason: `Human approval required due to ${risk.riskLevel} risk (${risk.categories.join(', ')})`,
      };
    }

    if (risk.riskLevel === 'LOW' || risk.riskLevel === 'MEDIUM') {
      return {
        allowed: true,
        action: 'ALLOW_WITH_WARNING',
        reason: `Proceeding with warning (${risk.riskLevel}): ${risk.categories.join(', ')}`,
      };
    }

    return { allowed: true, action: 'ALLOW' };
  }
}

export const policyEngineService = new PolicyEngineService();
export default policyEngineService;

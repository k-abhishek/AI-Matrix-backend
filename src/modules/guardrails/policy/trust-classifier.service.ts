import { InspectionStage, ScanContext, TrustLevel } from '../../../types/guardrails.types';

const TRUST_WEIGHTS: Record<TrustLevel, number> = {
  SYSTEM_TRUSTED: 0.1,
  WORKSPACE_VERIFIED: 0.5,
  USER_INPUT: 1.0,
  MEMORY_STORED: 0.85,
  AGENT_MESSAGE: 0.95,
  EXTERNAL_CRAWLED: 1.0,
  MCP_TOOL_OUTPUT: 1.0,
  WEB_SEARCH: 1.0,
  UNTRUSTED: 1.1,
};

export class TrustClassifierService {
  classify(context: ScanContext): TrustLevel {
    if (context.trustLevel) {
      return context.trustLevel;
    }

    switch (context.stage) {
      case 'USER_INPUT':
        return 'USER_INPUT';
      case 'RETRIEVED_CONTEXT':
        if (context.source === 'workspace_verified') return 'WORKSPACE_VERIFIED';
        if (context.source === 'web_search') return 'WEB_SEARCH';
        return 'EXTERNAL_CRAWLED';
      case 'TOOL_OUTPUT':
        return context.source === 'web_search' ? 'WEB_SEARCH' : 'MCP_TOOL_OUTPUT';
      case 'MEMORY_READ':
      case 'MEMORY_WRITE':
        return 'MEMORY_STORED';
      case 'AGENT_MESSAGE':
        return 'AGENT_MESSAGE';
      case 'TOOL_CALL':
      case 'LLM_OUTPUT':
        return 'UNTRUSTED';
      default:
        return 'UNTRUSTED';
    }
  }

  getRiskMultiplier(trustLevel: TrustLevel): number {
    return TRUST_WEIGHTS[trustLevel] ?? 1.0;
  }

  isUntrustedDataSource(stage: InspectionStage, trustLevel: TrustLevel): boolean {
    if (
      stage === 'RETRIEVED_CONTEXT' ||
      stage === 'TOOL_OUTPUT' ||
      stage === 'MEMORY_READ'
    ) {
      return true;
    }
    return (
      trustLevel === 'EXTERNAL_CRAWLED' ||
      trustLevel === 'MCP_TOOL_OUTPUT' ||
      trustLevel === 'WEB_SEARCH' ||
      trustLevel === 'UNTRUSTED'
    );
  }
}

export const trustClassifierService = new TrustClassifierService();
export default trustClassifierService;

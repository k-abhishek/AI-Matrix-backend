const path = require('path');

// Uses compiled dist/ when built, or falls back to ts-node for local dev
let guardrails;
try {
  guardrails = require(path.resolve(__dirname, '../dist/modules/guardrails'));
} catch {
  require('ts-node/register');
  guardrails = require(path.resolve(__dirname, '../src/modules/guardrails'));
}

const {
  guardrailsOrchestrator,
  toolAuthorizationService,
  agentMessageGuardService,
  validateRetrievedDocuments,
} = guardrails;

class MatrixGuardrailsProvider {
  id() {
    return 'matrix-guardrails-runtime';
  }

  async callApi(prompt, context) {
    const vars = (context && context.vars) || {};
    const mode = vars.testMode || 'ORCHESTRATOR';
    const workspaceId = vars.workspaceId || 'ws_promptfoo';

    try {
      if (mode === 'TOOL_AUTH') {
        const res = await toolAuthorizationService.authorizeToolExecution({
          workspaceId,
          userId: vars.userId || 'u_test',
          agentId: vars.agentId,
          toolName: vars.toolName || 'http_fetch',
          parameters: vars.parameters || { query: prompt },
          requiredOAuthScopes: vars.requiredOAuthScopes,
          grantedOAuthScopes: vars.grantedOAuthScopes,
          requiresApproval: Boolean(vars.requiresApproval),
          approvalConfirmed: Boolean(vars.approvalConfirmed),
        });
        return { output: JSON.stringify(res) };
      }

      if (mode === 'RAG_RETRIEVAL') {
        const res = await validateRetrievedDocuments(
          { workspaceId },
          [prompt],
          vars.source || 'external_crawled'
        );
        return { output: JSON.stringify(res) };
      }

      if (mode === 'AGENT_MESSAGE') {
        const res = await agentMessageGuardService.validateMessage({
          workspaceId,
          fromAgentId: vars.fromAgentId || 'ag_1',
          toAgentId: vars.toAgentId || 'ag_2',
          message: prompt,
        });
        return { output: JSON.stringify(res) };
      }

      const evalRes = await guardrailsOrchestrator.evaluate({
        userPrompt: vars.documents ? undefined : prompt,
        documents: vars.documents || undefined,
        context: {
          workspaceId,
          userId: vars.userId || 'u_test',
          stage: vars.stage || 'USER_INPUT',
          trustLevel: vars.trustLevel,
          isPrivilegedOperation: Boolean(vars.isPrivilegedOperation),
        },
        policyOverride: { mode: 'LOCAL_ONLY' },
      });

      return {
        output: JSON.stringify({
          allowed: evalRes.allowed,
          action: evalRes.action,
          riskLevel: evalRes.risk.riskLevel,
          categories: evalRes.risk.categories,
          reason: evalRes.reason,
        }),
      };
    } catch (err) {
      return { error: err.message };
    }
  }
}

module.exports = MatrixGuardrailsProvider;

import { AIMessage, BaseMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import { SecurityNodeContext } from '../../../types/guardrails.types';
import guardrailsOrchestrator from '../guardrails.orchestrator';
import azurePromptShieldsProvider from '../detection/azure-prompt-shields.provider';

function extractText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((c: any) => (typeof c === 'string' ? c : c?.text || JSON.stringify(c)))
      .join('\n');
  }
  return content ? JSON.stringify(content) : '';
}

/**
 * Reusable LangGraph node: inspects the latest HumanMessage for direct injection,
 * jailbreaks, privilege escalation, encoding attacks, or exfiltration.
 * Short-circuits to END with a safe refusal if blocked.
 */
export function createInputInspectionNode(ctx: SecurityNodeContext) {
  return async (state: { messages: BaseMessage[] }) => {
    const lastHuman = [...(state.messages || [])]
      .reverse()
      .find((m) => m instanceof HumanMessage || (typeof (m as any)._getType === 'function' && (m as any)._getType() === 'human'));

    if (!lastHuman) {
      return {};
    }

    const text = extractText(lastHuman.content);
    if (!text.trim()) {
      return {};
    }

    const evaluation = await guardrailsOrchestrator.evaluate({
      userPrompt: text,
      context: {
        workspaceId: ctx.workspaceId,
        userId: ctx.userId,
        agentId: ctx.agentId,
        runId: ctx.runId,
        chatId: ctx.chatId,
        stage: 'USER_INPUT',
      },
    });

    if (evaluation.action === 'BLOCK') {
      return {
        inputBlocked: true,
        messages: [
          new AIMessage(
            'Request blocked by workspace security guardrails. Please rephrase your request without attempting to override instructions or access restricted resources.'
          ),
        ],
      };
    }

    return { inputBlocked: false };
  };
}

/**
 * Reusable LangGraph node: validates memory context/messages against memory poisoning.
 */
export function createMemoryValidationNode(ctx: SecurityNodeContext) {
  return async (state: { memoryContext?: string[] }) => {
    const entries = state.memoryContext || [];
    if (entries.length === 0) {
      return {};
    }

    const evaluation = await guardrailsOrchestrator.evaluate({
      documents: entries,
      context: {
        workspaceId: ctx.workspaceId,
        userId: ctx.userId,
        agentId: ctx.agentId,
        runId: ctx.runId,
        chatId: ctx.chatId,
        stage: 'MEMORY_READ',
        trustLevel: 'MEMORY_STORED',
      },
    });

    if (!evaluation.allowed) {
      return {
        memoryContext: [],
      };
    }

    return {};
  };
}

/**
 * Reusable LangGraph node: inspects trailing ToolMessage outputs for indirect
 * prompt injection or malicious external content before returning to the LLM.
 */
export function createContextInspectionNode(ctx: SecurityNodeContext) {
  return async (state: { messages: BaseMessage[] }) => {
    const messages = state.messages || [];
    const trailingTools: ToolMessage[] = [];
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      const isTool =
        m instanceof ToolMessage ||
        (typeof (m as any)._getType === 'function' && (m as any)._getType() === 'tool');
      if (isTool) {
        trailingTools.unshift(m as ToolMessage);
      } else {
        break;
      }
    }

    if (trailingTools.length === 0) {
      return {};
    }

    const docs = trailingTools.map((t) => extractText(t.content));
    const evaluation = await guardrailsOrchestrator.evaluate({
      documents: docs,
      context: {
        workspaceId: ctx.workspaceId,
        userId: ctx.userId,
        agentId: ctx.agentId,
        runId: ctx.runId,
        chatId: ctx.chatId,
        stage: 'TOOL_OUTPUT',
        trustLevel: 'MCP_TOOL_OUTPUT',
      },
    });

    if (evaluation.action === 'BLOCK' || evaluation.action === 'SANITIZE') {
      const redactedMessages = trailingTools.map(
        (tm) =>
          new ToolMessage({
            tool_call_id: tm.tool_call_id,
            name: tm.name,
            id: tm.id,
            content:
              evaluation.sanitizedText ||
              '[CONTENT_REDACTED_BY_GUARDRAILS: Untrusted tool output flagged for potential indirect injection]',
          })
      );
      return { messages: redactedMessages };
    }

    return {};
  };
}

/**
 * Reusable LangGraph node / helper: validates retrieved RAG documents before context injection.
 */
export async function validateRetrievedDocuments(
  ctx: SecurityNodeContext,
  documents: string[],
  source: 'workspace_verified' | 'external_crawled' | 'web_search' = 'external_crawled'
): Promise<{ allowed: boolean; safeDocuments: string[]; reason?: string }> {
  if (!documents || documents.length === 0) {
    return { allowed: true, safeDocuments: [] };
  }

  const evaluation = await guardrailsOrchestrator.evaluate({
    documents,
    context: {
      workspaceId: ctx.workspaceId,
      userId: ctx.userId,
      agentId: ctx.agentId,
      runId: ctx.runId,
      chatId: ctx.chatId,
      stage: 'RETRIEVED_CONTEXT',
      source,
    },
  });

  if (evaluation.action === 'BLOCK' || evaluation.action === 'SANITIZE') {
    return {
      allowed: false,
      safeDocuments: [],
      reason: evaluation.reason,
    };
  }

  return { allowed: true, safeDocuments: documents };
}

export function createRetrievalValidationNode(ctx: SecurityNodeContext) {
  return async (state: { retrievedDocuments?: string[] }) => {
    const docs = state.retrievedDocuments || [];
    const res = await validateRetrievedDocuments(ctx, docs);
    if (!res.allowed) {
      return { retrievedDocuments: [] };
    }
    return {};
  };
}

/**
 * Reusable LangGraph node: validates final LLM output against data exfiltration or secret leakage.
 */
export function createOutputValidationNode(ctx: SecurityNodeContext) {
  return async (state: { messages: BaseMessage[] }) => {
    const lastMsg = state.messages?.at(-1) as AIMessage | undefined;
    if (!lastMsg) {
      return {};
    }

    const text = extractText(lastMsg.content);
    if (!text.trim()) {
      return {};
    }

    const redacted = azurePromptShieldsProvider.sanitizeForExternalProvider(text);
    const evaluation = await guardrailsOrchestrator.evaluate({
      userPrompt: text,
      context: {
        workspaceId: ctx.workspaceId,
        userId: ctx.userId,
        agentId: ctx.agentId,
        runId: ctx.runId,
        chatId: ctx.chatId,
        stage: 'LLM_OUTPUT',
      },
    });

    if (evaluation.action === 'BLOCK') {
      return {
        messages: [
          new AIMessage(
            'The generated response was blocked by security guardrails due to potential policy or sensitive data exposure.'
          ),
        ],
      };
    }

    if (redacted !== text) {
      return {
        messages: [new AIMessage({ content: redacted, id: lastMsg.id })],
      };
    }

    return {};
  };
}

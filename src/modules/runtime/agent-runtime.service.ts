import crypto from 'crypto';
import { Command } from '@langchain/langgraph';
import { BaseMessage, HumanMessage } from '@langchain/core/messages';
import prisma from '../../lib/prisma';
import {
  BadRequestError,
  ForbiddenError,
  NotFoundError,
} from '../../lib/errors';
import { WorkspaceContext } from '../../middleware/auth';
import modelFactoryService, { ModelProvider } from '../../services/modelFactory.service';
import chatRepository from '../chat/chat.repository';
import capabilityResolverService from '../capabilities/capability-resolver.service';
import graphBuilderService from './graph-builder.service';
import graphCacheService from './graph-cache.service';
import mongoCheckpointSaver from './mongo-checkpointer.service';
import { SanitizingCheckpointSaver, TRANSIENT_REDACTED_PLACEHOLDER } from './sanitizing-checkpointer.service';
import approvalService, { ResolveApprovalDecision } from '../approvals/approval.service';
import { AgentRun, AgentExecutionEvent } from '../../models/AgentRun';
import { IChatCitation, IChatMessage, IChatStep, IToolCall } from '../../models/ChatThread';
import contextWindowService from '../../services/contextWindow.service';
import {
  createVectorKnowledgeBaseTool,
  indianLegalResearchTool,
  vectorKnowledgeBaseTool,
  webSearchTool,
} from '../../tools';
import agentToolResolverService, {
  ActiveConnectionSummary,
  ApprovalRequiredEvent,
  ToolDisplayMeta,
  inferStatusPhase,
} from '../agents/agent-tool-resolver.service';
import logger from '../../lib/logger';

export interface ExecuteAgentInput {
  agentId: string;
  prompt: string;
  chatId?: string;
  versionId?: string;
  timezone?: string;
  userTime?: string;
}

export interface StreamAgentInput {
  chatId?: string;
  agentId?: string;
  prompt?: string;
  versionId?: string;
  timezone?: string;
  userTime?: string;
}

export interface RuntimeStreamCallbacks {
  onInit?: (data: { chatId: string }) => void;
  onStatus?: (data: { status: string; taskName?: string; tool?: string }) => void;
  onToken?: (chunk: string) => void;
  onToolStart?: (data: { tool: string; taskName?: string; input: any }) => void;
  onToolEnd?: (data: { tool: string; taskName?: string; citations?: IChatCitation[] }) => void;
  onApprovalRequired?: (data: {
    approvalId: string;
    approvalToken: string;
    toolName: string;
    parameters: Record<string, any>;
    message: string;
  }) => void;
  onDone?: (data: {
    chatId: string;
    message: string;
    toolCalls: IToolCall[];
    citations: IChatCitation[];
    steps: IChatStep[];
  }) => void;
  onError?: (error: Error) => void;
}

export class AgentRuntimeService {
  private async recordEvent(
    runId: string,
    workspaceId: string,
    seq: number,
    eventType:
      | 'LLM_START'
      | 'LLM_END'
      | 'SKILL_LOAD'
      | 'KB_RETRIEVAL'
      | 'TOOL_START'
      | 'TOOL_END'
      | 'APPROVAL_REQUIRED'
      | 'ERROR',
    payload?: Record<string, any>
  ) {
    try {
      await AgentExecutionEvent.create({
        runId,
        workspaceId,
        seq,
        eventType,
        payload,
        timestamp: new Date(),
      });
    } catch {
      // Best-effort telemetry
    }
  }

  /**
   * Resolves the AgentVersion for execution:
   * - Pins new threads to Agent.activeVersionId
   * - Enforces thread.agentVersionId on existing threads
   * - Rejects REVOKED versions
   */
  async resolveExecutionVersion(ctx: WorkspaceContext, input: ExecuteAgentInput) {
    const agent = await prisma.agent.findUnique({
      where: { id: input.agentId },
      include: {
        versions: { orderBy: { versionNumber: 'desc' } },
      },
    });

    if (!agent || (!agent.isSystem && agent.workspaceId !== ctx.workspaceId)) {
      throw new NotFoundError(`Agent '${input.agentId}' not found in this workspace`);
    }
    if (!agent.isSystem && agent.visibility === 'PERSONAL' && agent.ownerUserId !== ctx.userId) {
      throw new ForbiddenError('You do not have access to this personal agent');
    }
    if (agent.status === 'ARCHIVED') {
      throw new BadRequestError('Cannot execute an archived agent');
    }

    const chatId = input.chatId?.trim() || crypto.randomUUID();
    const existingThread = await chatRepository.findByChatId(chatId, {
      workspaceId: ctx.workspaceId,
      userId: ctx.userId,
    });

    const targetVersionId =
      existingThread?.agentVersionId ||
      input.versionId ||
      agent.activeVersionId ||
      agent.versions[0]?.id;

    if (!targetVersionId) {
      throw new BadRequestError('Agent has no executable version');
    }

    const version = agent.versions.find((v) => v.id === targetVersionId);
    if (!version) {
      throw new NotFoundError(`Agent version '${targetVersionId}' not found`);
    }
    if (version.status === 'REVOKED') {
      throw new ForbiddenError(
        'This agent version has been revoked by an administrator. Please start a new conversation with the latest published version.'
      );
    }

    if (!existingThread) {
      const thread = await chatRepository.createThread(
        chatId,
        input.prompt.slice(0, 50),
        {
          workspaceId: ctx.workspaceId,
          userId: ctx.userId,
          agentId: agent.id,
        }
      );
      thread.agentVersionId = version.id;
      await thread.save();
    } else if (!existingThread.agentVersionId) {
      existingThread.agentVersionId = version.id;
      await existingThread.save();
    }

    return { agent, version, chatId };
  }

  async execute(ctx: WorkspaceContext, input: ExecuteAgentInput) {
    const startTime = Date.now();
    const runId = crypto.randomUUID();
    const { agent, version, chatId } = await this.resolveExecutionVersion(ctx, input);

    await AgentRun.create({
      runId,
      workspaceId: ctx.workspaceId,
      userId: ctx.userId,
      chatId,
      agentId: agent.id,
      agentVersionId: version.id,
      status: 'RUNNING',
      provider: version.provider || undefined,
      llmModel: version.model || undefined,
      startedAt: new Date(),
    });

    let seq = 0;
    try {
      // Resolve attached KBs
      const kbLinks = await prisma.agentKnowledgeBase.findMany({
        where: {
          agentId: agent.id,
          isEnabled: true,
          OR: [{ agentVersionId: version.id }, { agentVersionId: null }],
        },
        select: { knowledgeBaseId: true },
      });
      const knowledgeBaseIds = [...new Set(kbLinks.map((k) => k.knowledgeBaseId))];

      // Resolve attached Skills
      const skillLinks = await prisma.agentSkill.findMany({
        where: {
          agentId: agent.id,
          isEnabled: true,
          OR: [{ agentVersionId: version.id }, { agentVersionId: null }],
        },
        include: { skill: true, skillVersion: true },
        orderBy: { priority: 'asc' },
      });

      const skills = skillLinks
        .filter((s) => s.skillVersion)
        .map((s) => ({
          key: s.skill.key,
          name: s.skill.name,
          summary: s.skillVersion!.summary,
          instructions: s.skillVersion!.instructions,
        }));

      // Resolve Tool Grants (WORKSPACE_SHARED & USER_DELEGATED) + bound/active connectors
      const { tools: grantedTools, connectionErrors } =
        await capabilityResolverService.resolveAgentGrants(ctx, agent.id, null);

      const connectorResolved = await this.resolveConnectorToolsSafe(
        ctx,
        agent.id,
        true,
        input.timezone,
        input.userTime
      );
      const grantedToolNames = new Set(grantedTools.map((t) => t.toolKey));
      const extraConnectorTools = connectorResolved.tools.filter(
        (t) => !grantedToolNames.has(t.name)
      );

      const approvalRequiredTools = new Set([
        ...grantedTools.filter((t) => t.requiresApproval).map((t) => t.toolKey),
        ...connectorResolved.approvalRequiredToolNames,
      ]);

      const allRuntimeTools = [
        ...grantedTools.map((t) => t.langchainTool),
        ...extraConnectorTools,
      ];

      const transientToolNames = new Set<string>([
        ...grantedTools.filter((t) => t.transientDataOnly).map((t) => t.toolKey),
        ...[...connectorResolved.toolMetaMap.values()]
          .filter((m) => m.transientDataOnly)
          .map((m) => m.uniqueToolName),
      ]);
      const grantedMetaMap = new Map(
        grantedTools.map((t) => [
          t.toolKey,
          {
            connectionId: t.connectionId,
            connectorKey: t.connectorKey,
            transientDataOnly: t.transientDataOnly,
          },
        ])
      );
      const effectiveCheckpointer =
        transientToolNames.size > 0
          ? new SanitizingCheckpointSaver(mongoCheckpointSaver, transientToolNames)
          : mongoCheckpointSaver;

      const toolSetHash = crypto
        .createHash('sha256')
        .update(
          JSON.stringify({
            kbs: knowledgeBaseIds,
            skills: skills.map((s) => s.key),
            tools: allRuntimeTools.map((t) => t.name),
          })
        )
        .digest('hex')
        .slice(0, 16);

      const cacheKey = graphCacheService.buildKey(version.id, version.configHash, toolSetHash);
      let compiledGraph = graphCacheService.get(cacheKey);

      if (!compiledGraph) {
        const { model } = modelFactoryService.createModel({
          provider: (version.provider as ModelProvider) || undefined,
          model: version.model || undefined,
          temperature: version.temperature,
          streaming: false,
        });

        compiledGraph = graphBuilderService.buildGraph({
          model,
          systemInstructions: this.appendRuntimePromptContext(
            version.systemInstructions,
            connectorResolved.activeConnections,
            input.timezone,
            input.userTime
          ),
          maxIterations: version.maxIterations,
          workspaceId: ctx.workspaceId,
          userId: ctx.userId,
          orgRole: ctx.orgRole,
          agentId: input.agentId,
          runId,
          chatId,
          knowledgeBaseIds,
          skills,
          tools: allRuntimeTools,
          approvalRequiredTools,
          checkpointer: effectiveCheckpointer,
          onApprovalInterrupt: async ({ toolName, args }) => {
            const gMeta = grantedMetaMap.get(toolName);
            const cMeta = connectorResolved.toolMetaMap.get(toolName);
            const approval = await approvalService.createApproval({
              workspaceId: ctx.workspaceId,
              runId,
              conversationId: chatId,
              agentVersionId: version.id,
              userId: ctx.userId,
              toolName,
              connectionId: gMeta?.connectionId || cMeta?.connectionId,
              connectorKey: gMeta?.connectorKey || cMeta?.connectorKey,
              parameters: args,
              isTransientData: transientToolNames.has(toolName),
            });
            await this.recordEvent(runId, ctx.workspaceId, ++seq, 'APPROVAL_REQUIRED', {
              approvalId: approval.id,
              toolName,
            });
            return approval.id;
          },
          onVerifyApproval: async ({ approvalId, toolName, args }) => {
            const gMeta = grantedMetaMap.get(toolName);
            const cMeta = connectorResolved.toolMetaMap.get(toolName);
            return approvalService.verifyAndConsumeApproval({
              approvalId,
              workspaceId: ctx.workspaceId,
              toolName,
              actualParameters: args,
              connectionId: gMeta?.connectionId || cMeta?.connectionId,
            });
          },
        });

        graphCacheService.set(cacheKey, compiledGraph);
      }

      const abortController = new AbortController();
      const timeoutHandle = setTimeout(() => abortController.abort(), version.timeoutMs);

      const result = await compiledGraph.invoke(
        { messages: [new HumanMessage(input.prompt)], iterationCount: 0, citationUrls: [] },
        {
          configurable: {
            thread_id: chatId,
            workspaceId: ctx.workspaceId,
            userId: ctx.userId,
            runId,
          },
          recursionLimit: version.maxIterations * 2 + 4,
          signal: abortController.signal,
        }
      );

      clearTimeout(timeoutHandle);

      const resultMessages = Array.isArray(result.messages) ? result.messages : [];
      const lastMsg = resultMessages.at(-1) as any;
      const replyText =
        typeof lastMsg?.content === 'string'
          ? lastMsg.content
          : JSON.stringify(lastMsg?.content ?? '');

      const seenUrls = new Set<string>();
      const { toolCalls, citations, steps } = this.extractFromMessages(
        resultMessages,
        seenUrls,
        connectorResolved.toolMetaMap
      );

      await chatRepository.appendMessages(chatId, [
        { role: 'user', content: input.prompt, createdAt: new Date() },
        {
          role: 'assistant',
          content: replyText,
          toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
          citations: citations.length > 0 ? citations : undefined,
          steps: steps.length > 0 ? steps : undefined,
          createdAt: new Date(),
        },
      ]);

      await AgentRun.updateOne(
        { runId },
        {
          $set: {
            status: 'COMPLETED',
            durationMs: Date.now() - startTime,
            completedAt: new Date(),
          },
        }
      );

      return {
        runId,
        chatId,
        agentId: agent.id,
        agentVersionId: version.id,
        message: replyText,
        toolCalls,
        citations,
        steps,
        connectionErrors,
      };
    } catch (err: any) {
      await this.recordEvent(runId, ctx.workspaceId, ++seq, 'ERROR', { message: err.message });
      await AgentRun.updateOne(
        { runId },
        {
          $set: {
            status: 'FAILED',
            error: err.message,
            durationMs: Date.now() - startTime,
            completedAt: new Date(),
          },
        }
      );
      throw err;
    }
  }

  async resolveApproval(
    ctx: WorkspaceContext,
    approvalId: string,
    decision: boolean | ResolveApprovalDecision
  ) {
    const normalized: ResolveApprovalDecision =
      typeof decision === 'boolean'
        ? { action: decision ? 'APPROVE' : 'REJECT' }
        : decision;

    const { approval, approved, effectiveParameters, expectedPayloadHash } =
      await approvalService.resolveApproval(ctx, approvalId, normalized);

    return {
      approval,
      resumeCommand: new Command({
        resume: {
          approved,
          approvalId,
          effectiveParameters,
          expectedPayloadHash,
        },
      }),
    };
  }

  private getToolMeta(
    toolName: string,
    toolMetaMap?: Map<string, ToolDisplayMeta>
  ): { taskName: string; statusPhase: string } {
    const mapped = toolMetaMap?.get(toolName);
    if (mapped) {
      return { taskName: mapped.taskName, statusPhase: mapped.statusPhase };
    }
    if (toolName === 'search_knowledge_base') {
      return { taskName: 'Knowledge Base: Search', statusPhase: 'Searching' };
    }
    if (toolName === 'web_search') {
      return { taskName: 'Web: Search', statusPhase: 'Searching' };
    }
    if (toolName === 'load_skill') {
      return { taskName: 'Loading skill', statusPhase: 'Working' };
    }
    return {
      taskName: toolName,
      statusPhase: inferStatusPhase(toolName, false),
    };
  }

  private appendRuntimePromptContext(
    baseInstructions: string,
    activeConnections: ActiveConnectionSummary[],
    timezone?: string,
    userTime?: string
  ): string {
    const resolvedTz =
      timezone?.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    let formattedLocalTime = userTime?.trim();
    if (!formattedLocalTime) {
      try {
        formattedLocalTime = new Intl.DateTimeFormat('en-CA', {
          timeZone: resolvedTz,
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
          hour12: false,
          timeZoneName: 'shortOffset',
        }).format(new Date());
      } catch {
        formattedLocalTime = new Date().toISOString();
      }
    }

    let prompt = `${baseInstructions}\n\nCurrent user local time: ${formattedLocalTime} (Timezone: ${resolvedTz}). Use this local time and timezone when interpreting relative dates/times (such as "today", "tomorrow", "latest", or "this week") and when presenting timestamps or calendar events to the user.\n\nWhen tool results (such as web_search or connector tools) are returned, always synthesize and summarize those results to directly answer the user's question. Never ask the user to repeat or provide their question when a question and tool results are already in the conversation.`;

    if (!activeConnections.length) return prompt;
    const connectionLines = activeConnections
      .map((c) => `- ${c.name} (${c.connectorName}, ${c.toolCount} tools)`)
      .join('\n');
    return `${prompt}\n\nYou also have access to the user's connected integrations:\n${connectionLines}\n\nUse these tools whenever the user's request involves data or actions from those services. Never claim you lack access to the user's accounts or emails when a relevant connected integration tool is available. If a tool returns APPROVAL_REQUIRED, inform the user that confirmation is needed in the approval prompt before the action can run.`;
  }

  private async resolveConnectorToolsSafe(
    ctx: WorkspaceContext,
    agentId: string,
    approvalConfirmed: boolean,
    timezone?: string,
    userTime?: string,
    onApprovalRequired?: (payload: ApprovalRequiredEvent) => void
  ) {
    try {
      return await agentToolResolverService.resolveToolsWithMeta({
        agentId,
        workspaceId: ctx.workspaceId,
        userId: ctx.userId,
        orgRole: ctx.orgRole,
        approvalConfirmed,
        timezone,
        userTime,
        onApprovalRequired,
      });
    } catch (err: any) {
      logger.warn(`[AgentRuntimeService] Could not resolve connector tools: ${err.message}`);
      return {
        tools: [] as any[],
        toolMetaMap: new Map<string, ToolDisplayMeta>(),
        activeConnections: [] as ActiveConnectionSummary[],
        approvalRequiredToolNames: new Set<string>(),
      };
    }
  }

  private extractCitationsFromOutput(rawOutput: any, seenUrls: Set<string>): IChatCitation[] {
    const citations: IChatCitation[] = [];
    try {
      const content =
        typeof rawOutput === 'object' && rawOutput !== null && 'content' in rawOutput
          ? rawOutput.content
          : rawOutput;
      const parsed = typeof content === 'string' ? JSON.parse(content) : content;
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (item && item.url && !seenUrls.has(item.url)) {
            seenUrls.add(item.url);
            citations.push({
              index: seenUrls.size,
              pageId: item.pageId,
              crawlerId: item.crawlerId,
              url: item.url,
              title: item.title,
              score: typeof item.score === 'number' ? item.score : undefined,
              snippet: typeof item.content === 'string' ? item.content.slice(0, 300) : undefined,
            });
          }
        }
      }
    } catch {
      // Non-JSON tool output
    }
    return citations;
  }

  private extractFromMessages(
    messages: any[],
    seenUrls: Set<string>,
    toolMetaMap?: Map<string, ToolDisplayMeta>
  ): { toolCalls: IToolCall[]; citations: IChatCitation[]; steps: IChatStep[] } {
    const toolCalls: IToolCall[] = [];
    const citations: IChatCitation[] = [];
    const steps: IChatStep[] = [];

    for (const msg of messages) {
      const rawMsg = msg as any;
      if (rawMsg?.tool_calls && Array.isArray(rawMsg.tool_calls)) {
        for (const tc of rawMsg.tool_calls) {
          const toolName = tc.name || 'tool';
          const meta = this.getToolMeta(toolName, toolMetaMap);
          const isTransient = Boolean(toolMetaMap?.get(toolName)?.transientDataOnly);
          toolCalls.push({
            name: toolName,
            taskName: meta.taskName,
            args: isTransient ? { redacted: true } : tc.args,
            toolCallId: tc.id,
          });
          steps.push({
            type: 'tool',
            status: meta.statusPhase,
            taskName: meta.taskName,
            tool: toolName,
            input: isTransient ? { redacted: true } : tc.args,
            timestamp: new Date(),
          });
        }
      }

      const isToolMsg =
        (typeof rawMsg?._getType === 'function' && rawMsg._getType() === 'tool') ||
        rawMsg?.role === 'tool';
      if (isToolMsg) {
        const matching = toolCalls.find((tc) => tc.toolCallId === rawMsg.tool_call_id);
        const isTransient = Boolean(
          matching?.name && toolMetaMap?.get(matching.name)?.transientDataOnly
        );
        if (matching) {
          matching.output = isTransient ? TRANSIENT_REDACTED_PLACEHOLDER : rawMsg.content;
        }
        const newCitations = this.extractCitationsFromOutput(rawMsg.content, seenUrls);
        if (newCitations.length > 0) {
          citations.push(...newCitations);
          const matchingStep = [...steps]
            .reverse()
            .find((s) => s.type === 'tool' && s.tool === matching?.name && !s.citations);
          if (matchingStep) {
            matchingStep.citations = newCitations;
          }
        }
      }
    }

    return { toolCalls, citations, steps };
  }

  private async compileForAgentOrDefault(
    ctx: WorkspaceContext,
    params: {
      agentId: string | null;
      versionId: string | null;
      runId: string;
      chatId: string;
      streaming: boolean;
      timezone?: string;
      userTime?: string;
      onApprovalRequired?: RuntimeStreamCallbacks['onApprovalRequired'];
      resumedApproval?: { id: string; toolName: string };
    }
  ) {
    let pendingResumeApproval = params.resumedApproval;
    if (!params.agentId || !params.versionId) {
      const { model } = modelFactoryService.createModel({
        temperature: 0.7,
        streaming: params.streaming,
      });
      const connectorResolved = await this.resolveConnectorToolsSafe(
        ctx,
        'default-assistant',
        true,
        params.timezone,
        params.userTime
      );
      const transientToolNames = new Set<string>(
        [...connectorResolved.toolMetaMap.values()]
          .filter((m) => m.transientDataOnly)
          .map((m) => m.uniqueToolName)
      );
      const effectiveCheckpointer =
        transientToolNames.size > 0
          ? new SanitizingCheckpointSaver(mongoCheckpointSaver, transientToolNames)
          : mongoCheckpointSaver;
      const baseSystemInstructions =
        'You are a helpful and intelligent AI assistant Matrix. Provide concise, accurate answers. For questions involving Indian law, statutes, constitutional rights, employment/labour disputes, corporate compliance, criminal/civil procedure, taxation, or legal remedies, invoke the indian_legal_research tool first, pass relevant facts (including state and incident date if mentioned), and present your final answer in clear, conversational Markdown with headings, bullet points, verified citations. Never output raw JSON or wrap your response in a ```json code block.';
      const compiledGraph = graphBuilderService.buildGraph({
        model,
        systemInstructions: this.appendRuntimePromptContext(
          baseSystemInstructions,
          connectorResolved.activeConnections,
          params.timezone,
          params.userTime
        ),
        maxIterations: 15,
        workspaceId: ctx.workspaceId,
        userId: ctx.userId,
        orgRole: ctx.orgRole,
        agentId: 'default-assistant',
        runId: params.runId,
        chatId: params.chatId,
        knowledgeBaseIds: [],
        skills: [],
        tools: [
          ...connectorResolved.tools,
          createVectorKnowledgeBaseTool(ctx.workspaceId),
          webSearchTool,
          indianLegalResearchTool,
        ],
        approvalRequiredTools: connectorResolved.approvalRequiredToolNames,
        checkpointer: effectiveCheckpointer,
        onApprovalInterrupt: async ({ toolName, args }) => {
          if (pendingResumeApproval && pendingResumeApproval.toolName === toolName) {
            const reused = pendingResumeApproval;
            pendingResumeApproval = undefined;
            return reused.id;
          }
          const cMeta = connectorResolved.toolMetaMap.get(toolName);
          const approval = await approvalService.createApproval({
            workspaceId: ctx.workspaceId,
            runId: params.runId,
            conversationId: params.chatId,
            agentVersionId: null,
            userId: ctx.userId,
            toolName,
            connectionId: cMeta?.connectionId,
            connectorKey: cMeta?.connectorKey,
            parameters: args,
            isTransientData: transientToolNames.has(toolName),
          });
          return approval.id;
        },
        onVerifyApproval: async ({ approvalId, toolName, args }) => {
          const cMeta = connectorResolved.toolMetaMap.get(toolName);
          return approvalService.verifyAndConsumeApproval({
            approvalId,
            workspaceId: ctx.workspaceId,
            toolName,
            actualParameters: args,
            connectionId: cMeta?.connectionId,
          });
        },
      });
      return {
        compiledGraph,
        maxIterations: 15,
        timeoutMs: 60000,
        toolMetaMap: connectorResolved.toolMetaMap,
      };
    }

    const agent = await prisma.agent.findUnique({
      where: { id: params.agentId },
      include: { versions: true },
    });
    if (!agent || (!agent.isSystem && agent.workspaceId !== ctx.workspaceId)) {
      throw new NotFoundError(`Agent '${params.agentId}' not found in this workspace`);
    }
    if (!agent.isSystem && agent.visibility === 'PERSONAL' && agent.ownerUserId !== ctx.userId) {
      throw new ForbiddenError('You do not have access to this personal agent');
    }

    const version = agent.versions.find((v) => v.id === params.versionId);
    if (!version) {
      throw new NotFoundError(`Agent version '${params.versionId}' not found`);
    }
    if (version.status === 'REVOKED') {
      const err = new ForbiddenError(
        'This agent version has been revoked by an administrator. Please start a new conversation with the latest published version.'
      );
      (err as any).code = 'VERSION_REVOKED';
      throw err;
    }

    const kbLinks = await prisma.agentKnowledgeBase.findMany({
      where: {
        agentId: agent.id,
        isEnabled: true,
        OR: [{ agentVersionId: version.id }, { agentVersionId: null }],
      },
      select: { knowledgeBaseId: true },
    });
    const knowledgeBaseIds = [...new Set(kbLinks.map((k) => k.knowledgeBaseId))];

    const skillLinks = await prisma.agentSkill.findMany({
      where: {
        agentId: agent.id,
        isEnabled: true,
        OR: [{ agentVersionId: version.id }, { agentVersionId: null }],
      },
      include: { skill: true, skillVersion: true },
      orderBy: { priority: 'asc' },
    });
    const skills = skillLinks
      .filter((s) => s.skillVersion)
      .map((s) => ({
        key: s.skill.key,
        name: s.skill.name,
        summary: s.skillVersion!.summary,
        instructions: s.skillVersion!.instructions,
      }));

    const { tools: grantedTools } = await capabilityResolverService.resolveAgentGrants(
      ctx,
      agent.id,
      null
    );
    const connectorResolved = await this.resolveConnectorToolsSafe(
      ctx,
      agent.id,
      true,
      params.timezone,
      params.userTime
    );
    const grantedToolNames = new Set(grantedTools.map((t) => t.toolKey));
    const extraConnectorTools = connectorResolved.tools.filter(
      (t) => !grantedToolNames.has(t.name)
    );
    const approvalRequiredTools = new Set([
      ...grantedTools.filter((t) => t.requiresApproval).map((t) => t.toolKey),
      ...connectorResolved.approvalRequiredToolNames,
    ]);

    const transientToolNames = new Set<string>([
      ...grantedTools.filter((t) => t.transientDataOnly).map((t) => t.toolKey),
      ...[...connectorResolved.toolMetaMap.values()]
        .filter((m) => m.transientDataOnly)
        .map((m) => m.uniqueToolName),
    ]);
    const grantedMetaMap = new Map(
      grantedTools.map((t) => [
        t.toolKey,
        {
          connectionId: t.connectionId,
          connectorKey: t.connectorKey,
          transientDataOnly: t.transientDataOnly,
        },
      ])
    );
    const effectiveCheckpointer =
      transientToolNames.size > 0
        ? new SanitizingCheckpointSaver(mongoCheckpointSaver, transientToolNames)
        : mongoCheckpointSaver;

    const { model } = modelFactoryService.createModel({
      provider: (version.provider as ModelProvider) || undefined,
      model: version.model || undefined,
      temperature: version.temperature,
      streaming: params.streaming,
    });

    const compiledGraph = graphBuilderService.buildGraph({
      model,
      systemInstructions: this.appendRuntimePromptContext(
        version.systemInstructions,
        connectorResolved.activeConnections,
        params.timezone,
        params.userTime
      ),
      maxIterations: version.maxIterations,
      workspaceId: ctx.workspaceId,
      userId: ctx.userId,
      orgRole: ctx.orgRole,
      agentId: params.agentId,
      runId: params.runId,
      chatId: params.chatId,
      knowledgeBaseIds,
      skills,
      tools: [...grantedTools.map((t) => t.langchainTool), ...extraConnectorTools],
      approvalRequiredTools,
      checkpointer: effectiveCheckpointer,
      onApprovalInterrupt: async ({ toolName, args }) => {
        if (pendingResumeApproval && pendingResumeApproval.toolName === toolName) {
          const reused = pendingResumeApproval;
          pendingResumeApproval = undefined;
          return reused.id;
        }
        const gMeta = grantedMetaMap.get(toolName);
        const cMeta = connectorResolved.toolMetaMap.get(toolName);
        const approval = await approvalService.createApproval({
          workspaceId: ctx.workspaceId,
          runId: params.runId,
          conversationId: params.chatId,
          agentVersionId: version.id,
          userId: ctx.userId,
          toolName,
          connectionId: gMeta?.connectionId || cMeta?.connectionId,
          connectorKey: gMeta?.connectorKey || cMeta?.connectorKey,
          parameters: args,
          isTransientData: transientToolNames.has(toolName),
        });
        return approval.id;
      },
      onVerifyApproval: async ({ approvalId, toolName, args }) => {
        const gMeta = grantedMetaMap.get(toolName);
        const cMeta = connectorResolved.toolMetaMap.get(toolName);
        return approvalService.verifyAndConsumeApproval({
          approvalId,
          workspaceId: ctx.workspaceId,
          toolName,
          actualParameters: args,
          connectionId: gMeta?.connectionId || cMeta?.connectionId,
        });
      },
    });

    return {
      compiledGraph,
      maxIterations: version.maxIterations,
      timeoutMs: version.timeoutMs,
      toolMetaMap: connectorResolved.toolMetaMap,
    };
  }

  private async runGraphStream(
    ctx: WorkspaceContext,
    params: {
      compiledGraph: any;
      graphInput: any;
      chatId: string;
      runId: string;
      agentId?: string | null;
      versionId?: string | null;
      maxIterations: number;
      timeoutMs: number;
      promptForPersistence?: string;
      userMessageAlreadyPersisted: boolean;
      initialSteps?: IChatStep[];
      toolMetaMap?: Map<string, ToolDisplayMeta>;
      resumedApprovalId?: string;
      wasToolApprovalEmitted?: () => boolean;
    },
    callbacks: RuntimeStreamCallbacks,
    signal?: AbortSignal
  ) {
    const startTime = Date.now();
    const extractedToolCalls: IToolCall[] = [];
    const extractedCitations: IChatCitation[] = [];
    const extractedSteps: IChatStep[] = [...(params.initialSteps ?? [])];
    const seenUrls = new Set<string>();
    let fullAssistantContent = '';
    let hasEmittedComposing = false;
    let streamedInterrupt: any = null;
    let approvalEmitted = false;
    let seq = 0;

    const emitApprovalRequired = async (payload: {
      approvalId: string;
      approvalToken: string;
      toolName: string;
      parameters: Record<string, any>;
      message: string;
    }) => {
      if (approvalEmitted) return;
      approvalEmitted = true;
      const meta = params.toolMetaMap?.get(payload.toolName);
      extractedSteps.push({
        type: 'approval',
        status: 'ApprovalRequired',
        taskName: `Approval required: ${payload.toolName}`,
        tool: payload.toolName,
        input: meta?.transientDataOnly ? undefined : payload.parameters,
        timestamp: new Date(),
      });
      callbacks.onStatus?.({
        status: 'ApprovalRequired',
        taskName: `Approval required: ${payload.toolName}`,
        tool: payload.toolName,
      });
      await AgentRun.updateOne(
        { runId: params.runId },
        { $set: { status: 'WAITING_APPROVAL', pendingSteps: extractedSteps } }
      );
      await chatRepository.upsertPendingApprovalMessage(params.chatId, {
        userPromptToAppend:
          params.promptForPersistence && !params.userMessageAlreadyPersisted
            ? params.promptForPersistence
            : undefined,
        approval: {
          approvalId: payload.approvalId,
          approvalToken: payload.approvalToken,
          status: 'PENDING',
          toolName: payload.toolName,
          taskName: meta?.taskName || `Approval required: ${payload.toolName}`,
          connectionId: meta?.connectionId,
          connectionName: meta?.connectionName,
          connectorKey: meta?.connectorKey,
          parameters: meta?.transientDataOnly ? undefined : payload.parameters,
          message: payload.message,
        },
        steps: extractedSteps,
      });
      await this.recordEvent(params.runId, ctx.workspaceId, ++seq, 'APPROVAL_REQUIRED', {
        approvalId: payload.approvalId,
        toolName: payload.toolName,
      });
      callbacks.onApprovalRequired?.(payload);
    };

    const emitStatus = (status: string, taskName?: string, tool?: string) => {
      extractedSteps.push({
        type: 'status',
        status,
        taskName,
        ...(tool ? { tool } : {}),
        timestamp: new Date(),
      });
      callbacks.onStatus?.({ status, taskName, ...(tool ? { tool } : {}) });
    };

    const persistThreadResult = async (contentToSave: string) => {
      let updatedExistingApprovalMsg = false;
      if (params.resumedApprovalId) {
        const updated = await chatRepository.updateApprovalMessage(
          params.chatId,
          params.resumedApprovalId,
          {
            content: contentToSave,
            toolCalls: extractedToolCalls,
            citations: extractedCitations,
            steps: extractedSteps,
          }
        );
        updatedExistingApprovalMsg = Boolean(updated);
      }

      if (!updatedExistingApprovalMsg) {
        const toAppend: IChatMessage[] = [];
        if (params.promptForPersistence && !params.userMessageAlreadyPersisted) {
          toAppend.push({ role: 'user', content: params.promptForPersistence, createdAt: new Date() });
        }
        toAppend.push({
          role: 'assistant',
          content: contentToSave,
          toolCalls: extractedToolCalls.length > 0 ? extractedToolCalls : undefined,
          citations: extractedCitations.length > 0 ? extractedCitations : undefined,
          steps: extractedSteps.length > 0 ? extractedSteps : undefined,
          createdAt: new Date(),
        });
        await chatRepository.appendMessages(params.chatId, toAppend);
      }
    };

    const configurable = {
      thread_id: params.chatId,
      workspaceId: ctx.workspaceId,
      userId: ctx.userId,
      runId: params.runId,
    };

    const timeoutController = new AbortController();
    const timeoutHandle = setTimeout(() => timeoutController.abort(), params.timeoutMs);
    const combinedSignal = signal
      ? AbortSignal.any([signal, timeoutController.signal])
      : timeoutController.signal;

    try {
      const maxStreamAttempts = 2;
      for (let attempt = 0; attempt < maxStreamAttempts; attempt++) {
        try {
          const eventStream = params.compiledGraph.streamEvents(params.graphInput, {
            version: 'v2',
            configurable,
            recursionLimit: params.maxIterations * 2 + 4,
            signal: combinedSignal,
          });

          for await (const event of eventStream) {
            if (signal?.aborted) {
              if (params.resumedApprovalId || fullAssistantContent !== '' || extractedToolCalls.length > 0) {
                await persistThreadResult(fullAssistantContent).catch(() => {});
              }
              return;
            }
            if (timeoutController.signal.aborted) {
              throw new Error(`Agent execution timed out after ${params.timeoutMs}ms`);
            }

            if (
              event.event === 'on_chat_model_stream' &&
              (!event.metadata?.langgraph_node || event.metadata.langgraph_node === 'agent_llm')
            ) {
              const chunk = event.data?.chunk;
              let textChunk = '';
              if (typeof chunk?.content === 'string') {
                textChunk = chunk.content;
              } else if (Array.isArray(chunk?.content)) {
                for (const part of chunk.content) {
                  if (typeof part === 'string') textChunk += part;
                  else if (part && typeof part === 'object' && typeof (part as any).text === 'string') {
                    textChunk += (part as any).text;
                  }
                }
              }
              if (textChunk) {
                if (!hasEmittedComposing) {
                  hasEmittedComposing = true;
                  emitStatus('Composing', 'Composing response');
                }
                fullAssistantContent += textChunk;
                callbacks.onToken?.(textChunk);
              }
            } else if (event.event === 'on_tool_start') {
              const toolName = event.name || 'tool';
              const meta = this.getToolMeta(toolName, params.toolMetaMap);
              extractedToolCalls.push({
                name: toolName,
                taskName: meta.taskName,
                args: event.data?.input,
              });
              extractedSteps.push({
                type: 'tool',
                status: meta.statusPhase,
                taskName: meta.taskName,
                tool: toolName,
                input: event.data?.input,
                timestamp: new Date(),
              });
              await this.recordEvent(params.runId, ctx.workspaceId, ++seq, 'TOOL_START', { toolName });
              callbacks.onStatus?.({ status: meta.statusPhase, taskName: meta.taskName, tool: toolName });
              callbacks.onToolStart?.({ tool: toolName, taskName: meta.taskName, input: event.data?.input });
            } else if (event.event === 'on_tool_end') {
              const toolName = event.name || 'tool';
              const meta = this.getToolMeta(toolName, params.toolMetaMap);
              const isTransient = Boolean(params.toolMetaMap?.get(toolName)?.transientDataOnly);
              const toolOutput = isTransient ? TRANSIENT_REDACTED_PLACEHOLDER : event.data?.output;
              const matching =
                [...extractedToolCalls].reverse().find((tc) => tc.name === toolName && !tc.output) ||
                extractedToolCalls.at(-1);
              if (matching) {
                matching.output = toolOutput;
                if (isTransient) matching.args = { redacted: true };
              }

              const citations = this.extractCitationsFromOutput(toolOutput, seenUrls);
              if (citations.length > 0) extractedCitations.push(...citations);

              const matchingStep =
                [...extractedSteps].reverse().find((s) => s.type === 'tool' && s.tool === toolName && !s.citations) ||
                extractedSteps.at(-1);
              if (matchingStep && matchingStep.type === 'tool' && citations.length > 0) {
                matchingStep.citations = citations;
              }

              await this.recordEvent(params.runId, ctx.workspaceId, ++seq, 'TOOL_END', { toolName });
              callbacks.onToolEnd?.({
                tool: toolName,
                taskName: meta.taskName,
                citations: citations.length > 0 ? citations : undefined,
              });
              hasEmittedComposing = false;
              emitStatus('Solving', 'Analyzing results');
            } else if (
              event.event === 'on_chain_stream' &&
              Array.isArray(event.data?.chunk?.__interrupt__) &&
              event.data.chunk.__interrupt__.length > 0
            ) {
              streamedInterrupt = event.data.chunk.__interrupt__[0];
            }
          }
          break;
        } catch (streamErr: unknown) {
          const streamMsg =
            streamErr instanceof Error ? streamErr.message : String(streamErr);
          const isTransientStreamParseError =
            streamMsg.includes('Failed to parse stream') ||
            streamMsg.includes('Error parsing JSON response');

          if (!isTransientStreamParseError || signal?.aborted || timeoutController.signal.aborted) {
            throw streamErr;
          }

          // If tokens were already streamed and the stream parser errored at EOF,
          // keep the streamed content so it is persisted and onDone is emitted.
          if (fullAssistantContent !== '') {
            break;
          }

          const canRetry = attempt === 0 && extractedToolCalls.length === 0;
          if (canRetry) {
            hasEmittedComposing = false;
            continue;
          }

          // Fallback to non-streaming graph invoke when stream parsing persists
          const { compiledGraph: fallbackGraph } = await this.compileForAgentOrDefault(ctx, {
            agentId: params.agentId ?? null,
            versionId: params.versionId ?? null,
            runId: params.runId,
            chatId: params.chatId,
            streaming: false,
          });

          const fallbackResult = await fallbackGraph.invoke(params.graphInput, {
            configurable,
            recursionLimit: params.maxIterations * 2 + 4,
            signal: combinedSignal,
          });

          const resultMessages: BaseMessage[] = Array.isArray(fallbackResult?.messages)
            ? fallbackResult.messages
            : [];
          const fallbackExtracted = this.extractFromMessages(
            resultMessages,
            seenUrls,
            params.toolMetaMap
          );
          extractedToolCalls.push(...fallbackExtracted.toolCalls);
          extractedCitations.push(...fallbackExtracted.citations);
          extractedSteps.push(...fallbackExtracted.steps);

          for (const tc of fallbackExtracted.toolCalls) {
            callbacks.onToolStart?.({
              tool: tc.name,
              taskName: tc.taskName,
              input: tc.args,
            });
            callbacks.onToolEnd?.({
              tool: tc.name,
              taskName: tc.taskName,
              citations: fallbackExtracted.citations.length > 0 ? fallbackExtracted.citations : undefined,
            });
          }

          const lastFallbackMsg = resultMessages.at(-1) as any;
          if (lastFallbackMsg) {
            if (typeof lastFallbackMsg.content === 'string') {
              fullAssistantContent = lastFallbackMsg.content;
            } else if (Array.isArray(lastFallbackMsg.content)) {
              fullAssistantContent = lastFallbackMsg.content
                .map((p: any) => (typeof p === 'string' ? p : p?.text ?? ''))
                .join('');
            }
          }

          emitStatus('Composing', 'Composing response');
          if (fullAssistantContent) {
            callbacks.onToken?.(fullAssistantContent);
          }
          break;
        }
      }

      // Check if execution paused at a LangGraph interrupt()
      const graphState = await params.compiledGraph.getState({ configurable }).catch((err: any) => {
        logger.warn(`[AgentRuntimeService] Failed to inspect graph state for interrupts: ${err?.message || err}`);
        return null;
      });
      const pendingInterrupt =
        (graphState as any)?.tasks
          ?.flatMap((t: any) => t.interrupts || [])
          ?.at(0) ?? streamedInterrupt;

      if (pendingInterrupt) {
        const val = (pendingInterrupt.value || {}) as Record<string, any>;
        const approvalId = String(val.approvalId || '');
        const toolName = String(val.toolName || 'tool');
        await emitApprovalRequired({
          approvalId,
          approvalToken: approvalId,
          toolName,
          parameters: (val.args as Record<string, any>) || {},
          message: `Action '${toolName}' requires human approval before execution.`,
        });
        return;
      }

      if (approvalEmitted || params.wasToolApprovalEmitted?.()) {
        return;
      }

      // Backfill final AI message / tool calls from graphState if streamEvents missed them
      const stateMessages = (graphState as any)?.values?.messages;
      if (Array.isArray(stateMessages) && stateMessages.length > 0) {
        if (fullAssistantContent === '') {
          const lastAi = [...stateMessages]
            .reverse()
            .find(
              (m: any) =>
                m?._getType?.() === 'ai' ||
                m?.getType?.() === 'ai' ||
                m?.constructor?.name === 'AIMessage' ||
                m?.type === 'ai' ||
                m?.role === 'assistant'
            );
          let fallbackText = '';
          if (typeof lastAi?.content === 'string') {
            fallbackText = lastAi.content;
          } else if (Array.isArray(lastAi?.content)) {
            fallbackText = lastAi.content
              .map((p: any) => (typeof p === 'string' ? p : typeof p?.text === 'string' ? p.text : ''))
              .join('');
          }
          if (fallbackText) {
            fullAssistantContent = fallbackText;
            callbacks.onToken?.(fallbackText);
          }
        }
        if (extractedToolCalls.length === 0) {
          const stateExtracted = this.extractFromMessages(stateMessages, seenUrls, params.toolMetaMap);
          if (stateExtracted.toolCalls.length > 0) {
            extractedToolCalls.push(...stateExtracted.toolCalls);
          }
          if (stateExtracted.citations.length > 0 && extractedCitations.length === 0) {
            extractedCitations.push(...stateExtracted.citations);
          }
          if (stateExtracted.steps.length > 0 && !extractedSteps.some((s) => s.type === 'tool')) {
            extractedSteps.push(...stateExtracted.steps);
          }
        }
      }

      if (signal?.aborted) {
        if (params.resumedApprovalId || fullAssistantContent !== '' || extractedToolCalls.length > 0) {
          await persistThreadResult(fullAssistantContent).catch(() => {});
        }
        return;
      }

      await persistThreadResult(fullAssistantContent);

      await AgentRun.updateOne(
        { runId: params.runId },
        {
          $set: {
            status: 'COMPLETED',
            durationMs: Date.now() - startTime,
            completedAt: new Date(),
          },
          $unset: { pendingSteps: '' },
        }
      );

      callbacks.onDone?.({
        chatId: params.chatId,
        message: fullAssistantContent,
        toolCalls: extractedToolCalls,
        citations: extractedCitations,
        steps: extractedSteps,
      });
    } catch (err: any) {
      if (signal?.aborted) {
        if (params.resumedApprovalId || fullAssistantContent !== '' || extractedToolCalls.length > 0) {
          await persistThreadResult(fullAssistantContent).catch(() => {});
        }
        return;
      }
      const effectiveErr =
        timeoutController.signal.aborted && !signal?.aborted
          ? new Error(`Agent execution timed out after ${params.timeoutMs}ms`)
          : err;
      if (effectiveErr?.name === 'AbortError') return;
      const fallbackErrorContent =
        fullAssistantContent || `Error: ${effectiveErr?.message || 'Agent execution failed'}`;
      await persistThreadResult(fallbackErrorContent).catch(() => {});
      await this.recordEvent(params.runId, ctx.workspaceId, ++seq, 'ERROR', { message: effectiveErr.message });
      await AgentRun.updateOne(
        { runId: params.runId },
        {
          $set: {
            status: 'FAILED',
            error: effectiveErr.message,
            durationMs: Date.now() - startTime,
            completedAt: new Date(),
          },
        }
      );
      callbacks.onError?.(effectiveErr instanceof Error ? effectiveErr : new Error(String(effectiveErr)));
    } finally {
      clearTimeout(timeoutHandle);
    }
  }

  /**
   * Streams a conversational turn using the pinned AgentVersion & MongoCheckpointSaver.
   */
  async streamExecution(
    ctx: WorkspaceContext,
    input: StreamAgentInput,
    callbacks: RuntimeStreamCallbacks,
    signal?: AbortSignal
  ) {
    const chatId = input.chatId?.trim() || crypto.randomUUID();
    const initialSteps: IChatStep[] = [];
    const pushInitialStatus = (status: string, taskName: string) => {
      initialSteps.push({ type: 'status', status, taskName, timestamp: new Date() });
      callbacks.onStatus?.({ status, taskName });
    };

    callbacks.onInit?.({ chatId });
    pushInitialStatus('Working', 'Understanding your request');

    const existingThread = await chatRepository.findByChatId(chatId, {
      workspaceId: ctx.workspaceId,
      userId: ctx.userId,
    });

    const lastThreadMsg = existingThread?.messages?.at(-1);
    const trimmedPrompt = input.prompt?.trim();
    const resolvedPrompt =
      trimmedPrompt ||
      (lastThreadMsg?.role === 'user' ? lastThreadMsg.content : '');

    if (!resolvedPrompt) {
      throw new BadRequestError('Prompt is required when no pending user message exists in thread');
    }

    const userMessageAlreadyPersisted = Boolean(
      existingThread &&
        lastThreadMsg?.role === 'user' &&
        lastThreadMsg.content.trim() === resolvedPrompt
    );

    const agentId = existingThread?.agentId || input.agentId || null;
    let versionId = existingThread?.agentVersionId || input.versionId || null;

    if (agentId && !versionId) {
      const agent = await prisma.agent.findUnique({ where: { id: agentId } });
      versionId = agent?.activeVersionId || null;
    }

    if (!existingThread) {
      await chatRepository.createThread(
        chatId,
        resolvedPrompt.slice(0, 50),
        {
          workspaceId: ctx.workspaceId,
          userId: ctx.userId,
          agentId: agentId ?? undefined,
          agentVersionId: versionId ?? undefined,
        }
      );
    }

    const runId = crypto.randomUUID();
    await AgentRun.create({
      runId,
      workspaceId: ctx.workspaceId,
      userId: ctx.userId,
      chatId,
      agentId: agentId || 'default-assistant',
      agentVersionId: versionId || 'default',
      status: 'RUNNING',
      startedAt: new Date(),
    });

    let toolApprovalEmitted = false;
    const { compiledGraph, maxIterations, timeoutMs, toolMetaMap } =
      await this.compileForAgentOrDefault(ctx, {
        agentId,
        versionId,
        runId,
        chatId,
        streaming: true,
        timezone: input.timezone,
        userTime: input.userTime,
        onApprovalRequired: (data) => {
          toolApprovalEmitted = true;
          callbacks.onStatus?.({
            status: 'ApprovalRequired',
            taskName: `Approval required: ${data.toolName}`,
            tool: data.toolName,
          });
          callbacks.onApprovalRequired?.(data);
        },
      });

    // Avoid duplicating history when a LangGraph checkpoint already exists for this thread;
    // only hydrate via contextWindowService when no checkpoint exists yet.
    const existingCheckpoint = await mongoCheckpointSaver
      .getTuple({ configurable: { thread_id: chatId } })
      .catch(() => undefined);

    let graphMessages: any[] = [new HumanMessage(resolvedPrompt)];
    if (
      !existingCheckpoint &&
      existingThread &&
      existingThread.messages.length > (userMessageAlreadyPersisted ? 1 : 0)
    ) {
      const { model } = modelFactoryService.createModel({ streaming: false });
      const threadSlice = userMessageAlreadyPersisted
        ? ({
            ...(existingThread.toObject?.() || existingThread),
            messages: existingThread.messages.slice(0, -1),
          } as any)
        : existingThread;
      const prepared = await contextWindowService.prepareMessages({
        thread: threadSlice,
        newPrompt: resolvedPrompt,
        model,
        provider: 'google',
        includeSystemPrompt: false,
      });
      graphMessages = prepared.messages;
    }

    pushInitialStatus('Solving', 'Planning response');

    await this.runGraphStream(
      ctx,
      {
        compiledGraph,
        graphInput: { messages: graphMessages, iterationCount: 0, citationUrls: [] },
        chatId,
        runId,
        agentId,
        versionId,
        maxIterations,
        timeoutMs,
        promptForPersistence: resolvedPrompt,
        userMessageAlreadyPersisted,
        initialSteps,
        toolMetaMap,
        wasToolApprovalEmitted: () => toolApprovalEmitted,
      },
      callbacks,
      signal
    );
  }

  /**
   * Resolves a pending HITL approval and SSE-streams the resumed LangGraph turn.
   */
  async resumeApprovalStream(
    ctx: WorkspaceContext,
    approvalId: string,
    decision: boolean | ResolveApprovalDecision,
    callbacks: RuntimeStreamCallbacks,
    signal?: AbortSignal
  ) {
    let resolved: Awaited<ReturnType<AgentRuntimeService['resolveApproval']>>;
    try {
      resolved = await this.resolveApproval(ctx, approvalId, decision);
    } catch (err: any) {
      const snapshot = await approvalService
        .getApprovalSnapshot(approvalId, ctx.workspaceId)
        .catch(() => null);
      if (snapshot && snapshot.status !== 'PENDING') {
        const mappedStatus =
          snapshot.status === 'APPROVED' ||
          snapshot.status === 'REJECTED' ||
          snapshot.status === 'EXPIRED'
            ? snapshot.status
            : undefined;
        if (mappedStatus) {
          await chatRepository
            .updateApprovalMessage(snapshot.conversationId, snapshot.id, {
              approvalStatus: mappedStatus,
              resolvedAt: snapshot.resolvedAt || snapshot.expiresAt || new Date(),
            })
            .catch(() => {});
        }
      }
      throw err;
    }
    const { approval, resumeCommand } = resolved;
    const resolvedAction =
      typeof decision === 'boolean' ? (decision ? 'APPROVE' : 'REJECT') : decision.action;
    const approved = resolvedAction !== 'REJECT';
    const approvalStatus =
      resolvedAction === 'REJECT'
        ? 'REJECTED'
        : resolvedAction === 'EDIT_APPROVE'
          ? 'EDIT_APPROVE'
          : 'APPROVED';

    await chatRepository.updateApprovalMessage(approval.conversationId, approval.id, {
      approvalStatus,
      resolvedAt: new Date(),
      ...(resolvedAction === 'EDIT_APPROVE' &&
      typeof decision !== 'boolean' &&
      decision.editedParameters
        ? { editedParameters: decision.editedParameters }
        : {}),
    });
    const [thread, existingRun] = await Promise.all([
      chatRepository.findByChatId(approval.conversationId, {
        workspaceId: ctx.workspaceId,
      }),
      AgentRun.findOne({ runId: approval.runId }).lean(),
    ]);

    const initialSteps: IChatStep[] = Array.isArray((existingRun as any)?.pendingSteps)
      ? ([...(existingRun as any).pendingSteps] as IChatStep[])
      : [];
    const resumeTaskName = approved ? 'Resuming approved action' : 'Handling rejected action';
    initialSteps.push({
      type: 'status',
      status: 'Working',
      taskName: resumeTaskName,
      timestamp: new Date(),
    });

    callbacks.onInit?.({ chatId: approval.conversationId });
    callbacks.onStatus?.({
      status: 'Working',
      taskName: resumeTaskName,
    });

    const { compiledGraph, maxIterations, timeoutMs, toolMetaMap } =
      await this.compileForAgentOrDefault(ctx, {
        agentId: thread?.agentId || null,
        versionId: approval.agentVersionId,
        runId: approval.runId,
        chatId: approval.conversationId,
        streaming: true,
        resumedApproval: { id: approval.id, toolName: approval.toolName },
      });

    await AgentRun.updateOne({ runId: approval.runId }, { $set: { status: 'RUNNING' } });

    await this.runGraphStream(
      ctx,
      {
        compiledGraph,
        graphInput: resumeCommand,
        chatId: approval.conversationId,
        runId: approval.runId,
        maxIterations,
        timeoutMs,
        userMessageAlreadyPersisted: true,
        initialSteps,
        toolMetaMap,
        resumedApprovalId: approval.id,
      },
      callbacks,
      signal
    );
  }
}

export const agentRuntimeService = new AgentRuntimeService();
export default agentRuntimeService;

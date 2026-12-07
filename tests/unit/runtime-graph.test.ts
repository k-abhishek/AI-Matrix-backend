import { describe, it, expect, vi, beforeEach } from 'vitest';
import { GraphBuilderService } from '../../src/modules/runtime/graph-builder.service';
import { GraphCacheService } from '../../src/modules/runtime/graph-cache.service';
import { WorkflowSubgraphBuilder } from '../../src/modules/skills/workflow-subgraph.builder';
import { AgentRuntimeService } from '../../src/modules/runtime/agent-runtime.service';
import mongoCheckpointSaver, { MongoCheckpointSaver } from '../../src/modules/runtime/mongo-checkpointer.service';
import { LangGraphCheckpoint, LangGraphCheckpointWrite } from '../../src/models/LangGraphCheckpoint';
import { AgentRun, AgentExecutionEvent } from '../../src/models/AgentRun';
import contextWindowService from '../../src/services/contextWindow.service';
import prisma from '../../src/lib/prisma';
import chatRepository from '../../src/modules/chat/chat.repository';
import approvalService from '../../src/modules/approvals/approval.service';
import { ChatService } from '../../src/modules/chat/chat.service';
import { AIMessage, HumanMessage } from '@langchain/core/messages';
import { BadRequestError, ForbiddenError } from '../../src/lib/errors';

vi.mock('../../src/lib/prisma', () => ({
  default: {
    agent: {
      findUnique: vi.fn(),
    },
  },
}));

vi.mock('../../src/modules/chat/chat.repository', () => ({
  default: {
    findByChatId: vi.fn(),
    createThread: vi.fn(),
    appendMessages: vi.fn(),
    upsertPendingApprovalMessage: vi.fn(),
    updateApprovalMessage: vi.fn(),
  },
}));

describe('LangGraph Runtime, Cache, Workflow DAG & Pinning Tests (Steps 3-9)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('GraphBuilderService omits search_knowledge_base when 0 KBs and registers load_skill when skills exist', async () => {
    const builder = new GraphBuilderService();
    const fakeModel: any = {
      bindTools: vi.fn((tools: any[]) => {
        expect(tools.map((t) => t.name)).not.toContain('search_knowledge_base');
        expect(tools.map((t) => t.name)).toContain('load_skill');
        return {
          invoke: vi.fn().mockResolvedValue(new AIMessage('Hello without KB!')),
        };
      }),
      invoke: vi.fn().mockResolvedValue(new AIMessage('Hello without KB!')),
    };

    const compiled = builder.buildGraph({
      model: fakeModel,
      systemInstructions: 'Be concise.',
      maxIterations: 5,
      workspaceId: 'org_1',
      knowledgeBaseIds: [],
      skills: [
        {
          key: 'seo-writer',
          name: 'SEO Writer',
          summary: 'Write SEO content',
          instructions: 'Use H1/H2 headings.',
        },
      ],
      tools: [],
      approvalRequiredTools: new Set(),
    });

    const out = await compiled.invoke({ messages: [] });
    expect(out.messages.at(-1)?.content).toBe('Hello without KB!');
  });

  it('GraphBuilderService appends end-of-paragraph citation instruction when KB tool is enabled', async () => {
    const builder = new GraphBuilderService();
    let capturedSystemPrompt = '';
    const fakeModel: any = {
      bindTools: vi.fn(() => ({
        invoke: vi.fn().mockImplementation(async (messages: any[]) => {
          capturedSystemPrompt = String(messages[0]?.content ?? '');
          return new AIMessage('Answer. [1]');
        }),
      })),
    };

    const compiled = builder.buildGraph({
      model: fakeModel,
      systemInstructions: 'Be concise.',
      maxIterations: 5,
      workspaceId: 'org_1',
      knowledgeBaseIds: ['kb_1'],
      skills: [],
      tools: [],
      approvalRequiredTools: new Set(),
    });

    await compiled.invoke({ messages: [] });
    expect(capturedSystemPrompt).toContain('at the end of each paragraph after the full stop');
    expect(capturedSystemPrompt).toContain('"...end of the paragraph. [1]"');
  });

  it('GraphCacheService evicts LRU and invalidates by versionId', () => {
    const cache = new GraphCacheService(2);
    const k1 = cache.buildKey('v1', 'h1', 't1');
    const k2 = cache.buildKey('v2', 'h2', 't2');
    const k3 = cache.buildKey('v3', 'h3', 't3');

    cache.set(k1, 'g1');
    cache.set(k2, 'g2');
    cache.get(k1); // refresh k1
    cache.set(k3, 'g3'); // evicts k2

    expect(cache.get(k2)).toBeUndefined();
    expect(cache.get(k1)).toBe('g1');
    cache.invalidateByVersion('v1');
    expect(cache.get(k1)).toBeUndefined();
  });

  it('WorkflowSubgraphBuilder validates DAG edges and rejects unknown target nodes', () => {
    const wf = new WorkflowSubgraphBuilder();
    expect(() =>
      wf.validateDefinition({
        entryNodeId: 'start_node',
        maxIterations: 5,
        nodes: [{ id: 'start_node', type: 'llm', next: 'missing_node' }],
      })
    ).toThrow(BadRequestError);
  });

  it('AgentRuntimeService blocks execution of a REVOKED agent version', async () => {
    const runtime = new AgentRuntimeService();
    vi.mocked(chatRepository.findByChatId).mockResolvedValue(null);
    vi.mocked(prisma.agent.findUnique).mockResolvedValue({
      id: 'agent-1',
      workspaceId: 'org_1',
      ownerUserId: 'user_1',
      visibility: 'WORKSPACE',
      status: 'ACTIVE',
      activeVersionId: 'ver-revoked',
      versions: [{ id: 'ver-revoked', status: 'REVOKED' }],
    } as any);

    await expect(
      runtime.resolveExecutionVersion(
        {
          workspaceId: 'org_1',
          userId: 'user_1',
          orgId: 'org_1',
          orgRole: 'org:member',
          isOrganization: true,
        },
        { agentId: 'agent-1', prompt: 'hi' }
      )
    ).rejects.toThrow(ForbiddenError);
  });

  it('AgentRuntimeService persists streamed response and emits onDone when stream parser errors at EOF', async () => {
    const runtime = new AgentRuntimeService();
    vi.spyOn(AgentRun, 'create').mockResolvedValue({} as any);
    vi.spyOn(AgentRun, 'updateOne').mockResolvedValue({} as any);
    vi.spyOn(AgentExecutionEvent, 'create').mockResolvedValue({} as any);
    vi.spyOn(mongoCheckpointSaver, 'getTuple').mockResolvedValue({ checkpoint: {} } as any);
    vi.mocked(chatRepository.findByChatId).mockResolvedValue({
      chatId: 'chat-2',
      messages: [
        { role: 'user', content: 'first', createdAt: new Date() },
        { role: 'assistant', content: 'first reply', createdAt: new Date() },
      ],
    } as any);
    vi.mocked(chatRepository.appendMessages).mockResolvedValue({} as any);
    const prepareSpy = vi.spyOn(contextWindowService, 'prepareMessages');

    const fakeCompiledGraph = {
      streamEvents: vi.fn(async function* () {
        yield { event: 'on_chat_model_stream', data: { chunk: { content: 'Hello ' } } };
        yield { event: 'on_chat_model_stream', data: { chunk: { content: 'world' } } };
        throw new Error('[GoogleGenerativeAI Error]: Failed to parse stream');
      }),
      getState: vi.fn().mockResolvedValue({ tasks: [] }),
    };
    const compileSpy = vi
      .spyOn(runtime as any, 'compileForAgentOrDefault')
      .mockResolvedValue({ compiledGraph: fakeCompiledGraph, maxIterations: 15, timeoutMs: 60000 });

    const statuses: string[] = [];
    const tokens: string[] = [];
    let donePayload: any = null;
    let errorPayload: Error | null = null;

    await runtime.streamExecution(
      { workspaceId: 'org_1', userId: 'user_1', isOrganization: true },
      { chatId: 'chat-2', prompt: 'second' },
      {
        onStatus: (d) => statuses.push(d.status),
        onToken: (t) => tokens.push(t),
        onDone: (d) => {
          donePayload = d;
        },
        onError: (e) => {
          errorPayload = e;
        },
      }
    );

    expect(errorPayload).toBeNull();
    expect(prepareSpy).not.toHaveBeenCalled();
    expect(compileSpy).toHaveBeenCalledTimes(1);
    expect(fakeCompiledGraph.streamEvents).toHaveBeenCalledWith(
      expect.objectContaining({
        iterationCount: 0,
        messages: [expect.any(HumanMessage)],
      }),
      expect.anything()
    );
    expect(tokens.join('')).toBe('Hello world');
    expect(statuses).not.toContain('Done');
    expect(chatRepository.appendMessages).toHaveBeenCalledWith(
      'chat-2',
      expect.arrayContaining([
        expect.objectContaining({ role: 'user', content: 'second' }),
        expect.objectContaining({ role: 'assistant', content: 'Hello world' }),
      ])
    );
    expect(donePayload).toEqual(
      expect.objectContaining({ chatId: 'chat-2', message: 'Hello world' })
    );
  });

  it('AgentRuntimeService falls back to non-streaming invoke when stream fails before emitting tokens', async () => {
    const runtime = new AgentRuntimeService();
    vi.spyOn(AgentRun, 'create').mockResolvedValue({} as any);
    vi.spyOn(AgentRun, 'updateOne').mockResolvedValue({} as any);
    vi.spyOn(AgentExecutionEvent, 'create').mockResolvedValue({} as any);
    vi.spyOn(mongoCheckpointSaver, 'getTuple').mockResolvedValue(undefined);
    vi.mocked(chatRepository.findByChatId).mockResolvedValue(null);
    vi.mocked(chatRepository.createThread).mockResolvedValue({} as any);
    vi.mocked(chatRepository.appendMessages).mockResolvedValue({} as any);

    const streamingGraph = {
      streamEvents: vi.fn(async function* () {
        throw new Error('[GoogleGenerativeAI Error]: Failed to parse stream');
      }),
      getState: vi.fn().mockResolvedValue({ tasks: [] }),
    };
    const fallbackGraph = {
      invoke: vi.fn().mockResolvedValue({ messages: [new AIMessage('Fallback reply')] }),
    };

    vi.spyOn(runtime as any, 'compileForAgentOrDefault')
      .mockResolvedValueOnce({ compiledGraph: streamingGraph, maxIterations: 15, timeoutMs: 60000 })
      .mockResolvedValueOnce({ compiledGraph: fallbackGraph, maxIterations: 15, timeoutMs: 60000 });

    const tokens: string[] = [];
    let donePayload: any = null;

    await runtime.streamExecution(
      { workspaceId: 'org_1', userId: 'user_1', isOrganization: true },
      { chatId: 'chat-3', prompt: 'hello' },
      {
        onToken: (t) => tokens.push(t),
        onDone: (d) => {
          donePayload = d;
        },
      }
    );

    expect(streamingGraph.streamEvents).toHaveBeenCalledTimes(2);
    expect(fallbackGraph.invoke).toHaveBeenCalledTimes(1);
    expect(tokens).toEqual(['Fallback reply']);
    expect(chatRepository.appendMessages).toHaveBeenCalledWith(
      'chat-3',
      expect.arrayContaining([
        expect.objectContaining({ role: 'user', content: 'hello' }),
        expect.objectContaining({ role: 'assistant', content: 'Fallback reply' }),
      ])
    );
    expect(donePayload).toEqual(
      expect.objectContaining({ chatId: 'chat-3', message: 'Fallback reply' })
    );
  });

  it('MongoCheckpointSaver.getTuple deserializes checkpoint, metadata, and pending writes without iterable error', async () => {
    const saver = new MongoCheckpointSaver();
    const [, cpBytes] = await (saver as any).serde.dumpsTyped({
      v: 1,
      id: 'cp-1',
      ts: '2026-01-01T00:00:00.000Z',
      channel_values: { messages: [] },
      channel_versions: {},
      versions_seen: {},
    });
    const [, metaBytes] = await (saver as any).serde.dumpsTyped({ source: 'loop', step: 1 });
    const [writeType, writeBytes] = await (saver as any).serde.dumpsTyped({ ok: true });

    vi.spyOn(LangGraphCheckpoint, 'findOne').mockReturnValue({
      sort: () => ({
        lean: async () => ({
          threadId: 'thread-1',
          checkpointNs: '',
          checkpointId: 'cp-1',
          checkpoint: Buffer.from(cpBytes).toString('base64'),
          metadata: Buffer.from(metaBytes).toString('base64'),
        }),
      }),
    } as any);

    vi.spyOn(LangGraphCheckpointWrite, 'find').mockReturnValue({
      lean: async () => [
        {
          taskId: 'task-1',
          taskPath: '',
          idx: 0,
          channel: 'messages',
          type: writeType,
          value: Buffer.from(writeBytes).toString('base64'),
        },
      ],
    } as any);

    const tuple = await saver.getTuple({ configurable: { thread_id: 'thread-1' } });
    expect(tuple?.checkpoint.id).toBe('cp-1');
    expect(tuple?.metadata).toEqual({ source: 'loop', step: 1 });
    expect(tuple?.pendingWrites).toEqual([['task-1', 'messages', { ok: true }]]);
  });

  it('AgentRuntimeService emits ApprovalRequired status and onApprovalRequired when getState has pending interrupt', async () => {
    const runtime = new AgentRuntimeService();
    vi.spyOn(AgentRun, 'create').mockResolvedValue({} as any);
    vi.spyOn(AgentRun, 'updateOne').mockResolvedValue({} as any);
    vi.spyOn(AgentExecutionEvent, 'create').mockResolvedValue({} as any);
    vi.spyOn(mongoCheckpointSaver, 'getTuple').mockResolvedValue(undefined);
    vi.mocked(chatRepository.findByChatId).mockResolvedValue(null);
    vi.mocked(chatRepository.createThread).mockResolvedValue({} as any);

    const fakeCompiledGraph = {
      streamEvents: vi.fn(async function* () {
        yield { event: 'on_chain_start', name: 'LangGraph', data: {} };
      }),
      getState: vi.fn().mockResolvedValue({
        tasks: [
          {
            interrupts: [
              {
                value: {
                  approvalId: 'appr-123',
                  toolName: 'gmail_send_email',
                  args: { to: 'user@example.com' },
                },
              },
            ],
          },
        ],
      }),
    };

    vi.spyOn(runtime as any, 'compileForAgentOrDefault').mockResolvedValue({
      compiledGraph: fakeCompiledGraph,
      maxIterations: 15,
      timeoutMs: 60000,
    });

    const statuses: string[] = [];
    let approvalPayload: any = null;
    let donePayload: any = null;

    await runtime.streamExecution(
      { workspaceId: 'org_1', userId: 'user_1', isOrganization: true },
      { chatId: 'chat-appr-1', prompt: 'send email' },
      {
        onStatus: (d) => statuses.push(d.status),
        onApprovalRequired: (d) => {
          approvalPayload = d;
        },
        onDone: (d) => {
          donePayload = d;
        },
      }
    );

    expect(statuses).toContain('ApprovalRequired');
    expect(approvalPayload).toEqual({
      approvalId: 'appr-123',
      approvalToken: 'appr-123',
      toolName: 'gmail_send_email',
      parameters: { to: 'user@example.com' },
      message: "Action 'gmail_send_email' requires human approval before execution.",
    });
    expect(donePayload).toBeNull();
    expect(chatRepository.upsertPendingApprovalMessage).toHaveBeenCalledWith(
      'chat-appr-1',
      expect.objectContaining({
        userPromptToAppend: 'send email',
        approval: expect.objectContaining({
          approvalId: 'appr-123',
          status: 'PENDING',
          toolName: 'gmail_send_email',
          parameters: { to: 'user@example.com' },
        }),
      })
    );
  });

  it('AgentRuntimeService emits onApprovalRequired from on_chain_stream __interrupt__ if getState fails', async () => {
    const runtime = new AgentRuntimeService();
    vi.spyOn(AgentRun, 'create').mockResolvedValue({} as any);
    vi.spyOn(AgentRun, 'updateOne').mockResolvedValue({} as any);
    vi.spyOn(AgentExecutionEvent, 'create').mockResolvedValue({} as any);
    vi.spyOn(mongoCheckpointSaver, 'getTuple').mockResolvedValue(undefined);
    vi.mocked(chatRepository.findByChatId).mockResolvedValue(null);
    vi.mocked(chatRepository.createThread).mockResolvedValue({} as any);

    const fakeCompiledGraph = {
      streamEvents: vi.fn(async function* () {
        yield {
          event: 'on_chain_stream',
          name: 'LangGraph',
          data: {
            chunk: {
              __interrupt__: [
                {
                  value: {
                    approvalId: 'appr-stream-456',
                    toolName: 'jira_create_issue',
                    args: { summary: 'Bug' },
                  },
                },
              ],
            },
          },
        };
      }),
      getState: vi.fn().mockRejectedValue(new Error('checkpoint read failed')),
    };

    vi.spyOn(runtime as any, 'compileForAgentOrDefault').mockResolvedValue({
      compiledGraph: fakeCompiledGraph,
      maxIterations: 15,
      timeoutMs: 60000,
    });

    const statuses: string[] = [];
    let approvalPayload: any = null;
    let donePayload: any = null;

    await runtime.streamExecution(
      { workspaceId: 'org_1', userId: 'user_1', isOrganization: true },
      { chatId: 'chat-appr-2', prompt: 'create jira issue' },
      {
        onStatus: (d) => statuses.push(d.status),
        onApprovalRequired: (d) => {
          approvalPayload = d;
        },
        onDone: (d) => {
          donePayload = d;
        },
      }
    );

    expect(statuses).toContain('ApprovalRequired');
    expect(approvalPayload).toEqual({
      approvalId: 'appr-stream-456',
      approvalToken: 'appr-stream-456',
      toolName: 'jira_create_issue',
      parameters: { summary: 'Bug' },
      message: "Action 'jira_create_issue' requires human approval before execution.",
    });
    expect(donePayload).toBeNull();
    expect(chatRepository.upsertPendingApprovalMessage).toHaveBeenCalledWith(
      'chat-appr-2',
      expect.objectContaining({
        userPromptToAppend: 'create jira issue',
        approval: expect.objectContaining({
          approvalId: 'appr-stream-456',
          status: 'PENDING',
          toolName: 'jira_create_issue',
          parameters: { summary: 'Bug' },
        }),
      })
    );
  });

  it('AgentRuntimeService.resumeApprovalStream passes resumedApproval so replay does not recreate pending approval', async () => {
    const runtime = new AgentRuntimeService();
    vi.spyOn(AgentRun, 'findOne').mockReturnValue({ lean: async () => ({ pendingSteps: [] }) } as any);
    vi.spyOn(AgentRun, 'updateOne').mockResolvedValue({} as any);
    vi.spyOn(AgentExecutionEvent, 'create').mockResolvedValue({} as any);
    vi.mocked(chatRepository.findByChatId).mockResolvedValue({ chatId: 'chat-res-1', agentId: null } as any);
    vi.mocked(chatRepository.appendMessages).mockResolvedValue({} as any);
    vi.mocked(chatRepository.updateApprovalMessage).mockResolvedValue({ chatId: 'chat-res-1' } as any);

    vi.spyOn(runtime, 'resolveApproval').mockResolvedValue({
      approval: {
        id: 'appr-existing-1',
        runId: 'run-1',
        conversationId: 'chat-res-1',
        agentVersionId: null,
        toolName: 'gmail_send_email',
      } as any,
      resumeCommand: { resume: { approved: true } } as any,
    });

    const compileSpy = vi.spyOn(runtime as any, 'compileForAgentOrDefault').mockResolvedValue({
      compiledGraph: {
        streamEvents: vi.fn(async function* () {
          yield { event: 'on_chat_model_stream', data: { chunk: { content: 'Email sent!' } } };
        }),
        getState: vi.fn().mockResolvedValue({ tasks: [] }),
      },
      maxIterations: 15,
      timeoutMs: 60000,
    });

    let donePayload: any = null;
    await runtime.resumeApprovalStream(
      { workspaceId: 'org_1', userId: 'user_1', isOrganization: true },
      'appr-existing-1',
      { action: 'APPROVE' },
      {
        onDone: (d) => {
          donePayload = d;
        },
      }
    );

    expect(compileSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        resumedApproval: { id: 'appr-existing-1', toolName: 'gmail_send_email' },
      })
    );
    expect(chatRepository.updateApprovalMessage).toHaveBeenCalledWith(
      'chat-res-1',
      'appr-existing-1',
      expect.objectContaining({
        approvalStatus: 'APPROVED',
        resolvedAt: expect.any(Date),
      })
    );
    expect(chatRepository.updateApprovalMessage).toHaveBeenCalledWith(
      'chat-res-1',
      'appr-existing-1',
      expect.objectContaining({
        content: 'Email sent!',
      })
    );
    expect(donePayload).toEqual(expect.objectContaining({ chatId: 'chat-res-1', message: 'Email sent!' }));
  });

  it('AgentRuntimeService.resumeApprovalStream patches MongoDB when approval is already expired or resolved', async () => {
    const runtime = new AgentRuntimeService();
    vi.spyOn(runtime, 'resolveApproval').mockRejectedValue(
      new BadRequestError("Approval 'appr-exp-1' is already EXPIRED")
    );
    vi.spyOn(approvalService, 'getApprovalSnapshot').mockResolvedValue({
      id: 'appr-exp-1',
      workspaceId: 'org_1',
      conversationId: 'chat-exp-1',
      status: 'EXPIRED',
      resolvedAt: null,
      expiresAt: new Date('2026-12-07T10:00:00Z'),
    });
    vi.mocked(chatRepository.updateApprovalMessage).mockResolvedValue({ chatId: 'chat-exp-1' } as any);

    await expect(
      runtime.resumeApprovalStream(
        { workspaceId: 'org_1', userId: 'user_1', isOrganization: true },
        'appr-exp-1',
        { action: 'APPROVE' },
        {}
      )
    ).rejects.toThrow("Approval 'appr-exp-1' is already EXPIRED");

    expect(chatRepository.updateApprovalMessage).toHaveBeenCalledWith(
      'chat-exp-1',
      'appr-exp-1',
      expect.objectContaining({
        approvalStatus: 'EXPIRED',
        resolvedAt: new Date('2026-12-07T10:00:00Z'),
      })
    );
  });

  it('ChatService.getThread lazy-syncs PENDING approval cards that are APPROVED, REJECTED, or EXPIRED in Postgres', async () => {
    const chatSvc = new ChatService(chatRepository as any);
    const mockThread: any = {
      chatId: 'chat-sync-1',
      workspaceId: 'org_1',
      messages: [
        { role: 'user', content: 'send email', createdAt: new Date() },
        {
          role: 'assistant',
          content: '',
          approval: {
            approvalId: 'appr-1',
            status: 'PENDING',
            toolName: 'gmail_send_email',
          },
          createdAt: new Date(),
        },
        {
          role: 'assistant',
          content: '',
          approval: {
            approvalId: 'appr-2',
            status: 'PENDING',
            toolName: 'jira_create_issue',
          },
          createdAt: new Date(),
        },
      ],
    };

    vi.mocked(chatRepository.findByChatId).mockResolvedValue(mockThread);
    vi.mocked(chatRepository.updateApprovalMessage).mockResolvedValue(mockThread);
    vi.spyOn(approvalService, 'getApprovalsByIds').mockResolvedValue([
      {
        id: 'appr-1',
        conversationId: 'chat-sync-1',
        status: 'EXPIRED',
        resolvedAt: null,
        expiresAt: new Date('2026-12-07T11:00:00Z'),
      },
      {
        id: 'appr-2',
        conversationId: 'chat-sync-1',
        status: 'APPROVED',
        resolvedAt: new Date('2026-12-07T11:05:00Z'),
        expiresAt: new Date('2026-12-07T11:15:00Z'),
      },
    ]);

    const result = await chatSvc.getThread('chat-sync-1', { workspaceId: 'org_1' });

    expect(chatRepository.updateApprovalMessage).toHaveBeenCalledWith(
      'chat-sync-1',
      'appr-1',
      expect.objectContaining({
        approvalStatus: 'EXPIRED',
        resolvedAt: new Date('2026-12-07T11:00:00Z'),
      })
    );
    expect(chatRepository.updateApprovalMessage).toHaveBeenCalledWith(
      'chat-sync-1',
      'appr-2',
      expect.objectContaining({
        approvalStatus: 'APPROVED',
        resolvedAt: new Date('2026-12-07T11:05:00Z'),
      })
    );
    expect(result?.messages[1].approval?.status).toBe('EXPIRED');
    expect(result?.messages[2].approval?.status).toBe('APPROVED');
  });

  it('AgentRuntimeService.resumeApprovalStream backfills content from graphState.values.messages if streamEvents yields no tokens', async () => {
    const runtime = new AgentRuntimeService();
    vi.spyOn(AgentRun, 'findOne').mockReturnValue({
      lean: async () => ({
        pendingSteps: [{ type: 'approval', status: 'ApprovalRequired', tool: 'gmail_send_email', timestamp: new Date() }],
      }),
    } as any);
    vi.spyOn(AgentRun, 'updateOne').mockResolvedValue({} as any);
    vi.spyOn(AgentExecutionEvent, 'create').mockResolvedValue({} as any);
    vi.mocked(chatRepository.findByChatId).mockResolvedValue({ chatId: 'chat-gs-1', agentId: null } as any);
    vi.mocked(chatRepository.updateApprovalMessage).mockResolvedValue({ chatId: 'chat-gs-1' } as any);

    vi.spyOn(runtime, 'resolveApproval').mockResolvedValue({
      approval: {
        id: 'appr-gs-1',
        runId: 'run-gs-1',
        conversationId: 'chat-gs-1',
        agentVersionId: null,
        toolName: 'gmail_send_email',
      } as any,
      resumeCommand: { resume: { approved: true } } as any,
    });

    vi.spyOn(runtime as any, 'compileForAgentOrDefault').mockResolvedValue({
      compiledGraph: {
        streamEvents: vi.fn(async function* () {
          // No on_chat_model_stream chunks emitted
        }),
        getState: vi.fn().mockResolvedValue({
          tasks: [],
          values: {
            messages: [new AIMessage('Email was sent from graphState.')],
          },
        }),
      },
      maxIterations: 15,
      timeoutMs: 60000,
    });

    let donePayload: any = null;
    await runtime.resumeApprovalStream(
      { workspaceId: 'org_1', userId: 'user_1', isOrganization: true },
      'appr-gs-1',
      { action: 'APPROVE' },
      {
        onDone: (d) => {
          donePayload = d;
        },
      }
    );

    expect(chatRepository.updateApprovalMessage).toHaveBeenCalledWith(
      'chat-gs-1',
      'appr-gs-1',
      expect.objectContaining({
        content: 'Email was sent from graphState.',
        steps: expect.arrayContaining([
          expect.objectContaining({ type: 'approval', tool: 'gmail_send_email' }),
          expect.objectContaining({ type: 'status', taskName: 'Resuming approved action' }),
        ]),
      })
    );
    expect(donePayload).toEqual(
      expect.objectContaining({ chatId: 'chat-gs-1', message: 'Email was sent from graphState.' })
    );
  });

  it('AgentRuntimeService.resumeApprovalStream persists steps and error content when resumed execution fails', async () => {
    const runtime = new AgentRuntimeService();
    vi.spyOn(AgentRun, 'findOne').mockReturnValue({
      lean: async () => ({
        pendingSteps: [{ type: 'approval', status: 'ApprovalRequired', tool: 'gmail_send_email', timestamp: new Date() }],
      }),
    } as any);
    vi.spyOn(AgentRun, 'updateOne').mockResolvedValue({} as any);
    vi.spyOn(AgentExecutionEvent, 'create').mockResolvedValue({} as any);
    vi.mocked(chatRepository.findByChatId).mockResolvedValue({ chatId: 'chat-err-1', agentId: null } as any);
    vi.mocked(chatRepository.updateApprovalMessage).mockResolvedValue({ chatId: 'chat-err-1' } as any);

    vi.spyOn(runtime, 'resolveApproval').mockResolvedValue({
      approval: {
        id: 'appr-err-1',
        runId: 'run-err-1',
        conversationId: 'chat-err-1',
        agentVersionId: null,
        toolName: 'gmail_send_email',
      } as any,
      resumeCommand: { resume: { approved: true } } as any,
    });

    vi.spyOn(runtime as any, 'compileForAgentOrDefault').mockResolvedValue({
      compiledGraph: {
        streamEvents: vi.fn(async function* () {
          throw new Error('Gmail API 500');
        }),
        getState: vi.fn().mockResolvedValue({ tasks: [] }),
      },
      maxIterations: 15,
      timeoutMs: 60000,
    });

    let capturedErr: Error | null = null;
    await runtime.resumeApprovalStream(
      { workspaceId: 'org_1', userId: 'user_1', isOrganization: true },
      'appr-err-1',
      { action: 'APPROVE' },
      {
        onError: (e) => {
          capturedErr = e;
        },
      }
    );

    expect(capturedErr?.message).toBe('Gmail API 500');
    expect(chatRepository.updateApprovalMessage).toHaveBeenCalledWith(
      'chat-err-1',
      'appr-err-1',
      expect.objectContaining({
        content: 'Error: Gmail API 500',
        steps: expect.arrayContaining([
          expect.objectContaining({ type: 'approval', tool: 'gmail_send_email' }),
          expect.objectContaining({ type: 'status', taskName: 'Resuming approved action' }),
        ]),
      })
    );
  });

  it('AgentRuntimeService.streamExecution does not append an empty assistant message when aborted before output', async () => {
    const runtime = new AgentRuntimeService();
    vi.spyOn(AgentRun, 'create').mockResolvedValue({} as any);
    vi.spyOn(AgentRun, 'updateOne').mockResolvedValue({} as any);
    vi.spyOn(AgentExecutionEvent, 'create').mockResolvedValue({} as any);
    vi.spyOn(mongoCheckpointSaver, 'getTuple').mockResolvedValue(undefined);
    vi.mocked(chatRepository.findByChatId).mockResolvedValue({
      chatId: 'chat-abort-1',
      messages: [{ role: 'user', content: 'send a mail', createdAt: new Date() }],
    } as any);

    const abortController = new AbortController();
    vi.spyOn(runtime as any, 'compileForAgentOrDefault').mockResolvedValue({
      compiledGraph: {
        streamEvents: vi.fn(async function* () {
          abortController.abort();
          yield { event: 'on_chain_start', name: 'LangGraph', data: {} };
        }),
        getState: vi.fn().mockResolvedValue({ tasks: [] }),
      },
      maxIterations: 15,
      timeoutMs: 60000,
    });

    await runtime.streamExecution(
      { workspaceId: 'org_1', userId: 'user_1', isOrganization: true },
      { chatId: 'chat-abort-1', prompt: 'send a mail' },
      {},
      abortController.signal
    );

    expect(chatRepository.appendMessages).not.toHaveBeenCalled();
  });
});

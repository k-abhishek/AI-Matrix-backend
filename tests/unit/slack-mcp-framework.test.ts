import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AIMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import { SYSTEM_CONNECTOR_SEEDS } from '../../src/modules/connectors/connector.registry';
import { SlackOAuthProvider } from '../../src/modules/connections/oauth/providers/slack.oauth-provider';
import {
  SanitizingCheckpointSaver,
  TRANSIENT_REDACTED_PLACEHOLDER,
} from '../../src/modules/runtime/sanitizing-checkpointer.service';
import { McpDiscoveryService } from '../../src/modules/mcp/mcp-discovery.service';
import { ApprovalService } from '../../src/modules/approvals/approval.service';

describe('Slack MCP & Generic OAuth Framework', () => {
  describe('Catalog Seed Configuration', () => {
    it('configures slack as an MCP connector pinned to https://mcp.slack.com/mcp with transientDataOnly', () => {
      const slackSeed = SYSTEM_CONNECTOR_SEEDS.find((s) => s.key === 'slack');
      expect(slackSeed).toBeDefined();
      expect(slackSeed!.type).toBe('MCP');
      expect(slackSeed!.requiresBaseUrl).toBe(false);
      expect(slackSeed!.transientDataOnly).toBe(true);
      expect(slackSeed!.supportedAuth).toEqual(['OAUTH2_AUTHORIZATION_CODE']);
      expect(slackSeed!.defaultConfig?.serverUrl).toBe('https://mcp.slack.com/mcp');
      expect(slackSeed!.defaultConfig?.mcpTransport).toBe('STREAMABLE_HTTP');
      expect(slackSeed!.defaultConfig?.defaultConnectionScope).toBe('WORKSPACE_SHARED');
      expect(slackSeed!.defaultConfig?.requiresApproval).toBe(false);
      expect(slackSeed!.defaultConfig?.oauthScopeType).toBe('user_scope');
    });
  });

  describe('SlackOAuthProvider', () => {
    it('builds authorization URL with user_scope and PKCE S256', () => {
      const provider = new SlackOAuthProvider();
      // Mock env via spy if needed, or test URL shape when configured
      vi.spyOn(provider, 'isConfigured').mockReturnValue(true);
      const url = provider.buildAuthorizationUrl({
        state: 'test_state_123',
        redirectUri: 'http://localhost:4000/api/oauth/callback',
        scopes: ['channels:read', 'chat:write'],
        codeChallenge: 'challenge_abc',
      });

      const parsed = new URL(url);
      expect(parsed.origin + parsed.pathname).toBe('https://slack.com/oauth/v2/authorize');
      expect(parsed.searchParams.get('user_scope')).toBe('channels:read,chat:write');
      expect(parsed.searchParams.get('scope')).toBeNull();
      expect(parsed.searchParams.get('code_challenge')).toBe('challenge_abc');
      expect(parsed.searchParams.get('code_challenge_method')).toBe('S256');
      expect(parsed.searchParams.get('state')).toBe('test_state_123');
    });

    it('exchanges code for user token and workspace metadata and supports token refresh', async () => {
      const provider = new SlackOAuthProvider();
      vi.spyOn(provider, 'isConfigured').mockReturnValue(true);

      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce({
          json: async () => ({
            ok: true,
            team: { id: 'T_MOCK_TEAM', name: 'Mock Slack Workspace' },
            authed_user: {
              id: 'U_MOCK_USER',
              access_token: 'xoxp-mock-slack-access-1',
              refresh_token: 'xoxe-mock-slack-refresh-1',
              expires_in: 43200,
              scope: 'channels:read,chat:write',
            },
          }),
        } as any)
        .mockResolvedValueOnce({
          json: async () => ({
            ok: true,
            authed_user: {
              id: 'U_MOCK_USER',
              access_token: 'xoxp-mock-refreshed-2',
              refresh_token: 'xoxe-mock-refreshed-2',
              expires_in: 43200,
              scope: 'channels:read,chat:write',
            },
          }),
        } as any);

      const exchanged = await provider.exchangeCode({
        code: 'auth_code_1',
        redirectUri: 'http://localhost:4000/api/oauth/callback',
        codeVerifier: 'verifier_1',
      });

      expect(exchanged.accessToken).toBe('xoxp-mock-slack-access-1');
      expect(exchanged.refreshToken).toBe('xoxe-mock-slack-refresh-1');
      expect(exchanged.extraData?.slackTeamId).toBe('T_MOCK_TEAM');
      expect(exchanged.extraData?.slackTeamName).toBe('Mock Slack Workspace');

      const refreshed = await provider.refreshToken(exchanged.refreshToken!);
      expect(refreshed.accessToken).toBe('xoxp-mock-refreshed-2');
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      fetchSpy.mockRestore();
    });
  });

  describe('SanitizingCheckpointSaver (Strict Transient Data)', () => {
    it('redacts transient Slack tool calls and tool outputs before persisting to inner checkpointer', async () => {
      const putSpy = vi.fn().mockResolvedValue({ configurable: { thread_id: 't1' } });
      const putWritesSpy = vi.fn().mockResolvedValue(undefined);
      const innerSaver: any = {
        getTuple: vi.fn(),
        list: vi.fn(),
        put: putSpy,
        putWrites: putWritesSpy,
        deleteThread: vi.fn(),
      };

      const sanitizer = new SanitizingCheckpointSaver(
        innerSaver,
        new Set(['slack_slack_read_channel'])
      );

      const aiMsg = new AIMessage({
        content: '',
        tool_calls: [
          { id: 'call_slack_1', name: 'slack_slack_read_channel', args: { channel: 'C123' } },
          { id: 'call_kb_1', name: 'search_knowledge_base', args: { query: 'policy' } },
        ],
      });
      const slackToolMsg = new ToolMessage({
        content: 'Confidential Slack message from CEO: launch tomorrow',
        tool_call_id: 'call_slack_1',
        name: 'slack_slack_read_channel',
      });
      const kbToolMsg = new ToolMessage({
        content: 'Public KB result',
        tool_call_id: 'call_kb_1',
        name: 'search_knowledge_base',
      });

      await sanitizer.put(
        { configurable: { thread_id: 't1' } },
        {
          v: 1,
          id: 'cp1',
          ts: new Date().toISOString(),
          channel_values: {
            messages: [new HumanMessage('Check slack'), aiMsg, slackToolMsg, kbToolMsg],
          },
          channel_versions: {},
          versions_seen: {},
        },
        { source: 'loop', step: 1, parents: {} },
        {}
      );

      expect(putSpy).toHaveBeenCalledTimes(1);
      const savedCheckpoint = putSpy.mock.calls[0][1];
      const savedMessages = savedCheckpoint.channel_values.messages;
      const serialized = JSON.stringify(savedMessages);

      expect(serialized).not.toContain('Confidential Slack message from CEO');
      expect(serialized).not.toContain('C123');
      expect(serialized).toContain(TRANSIENT_REDACTED_PLACEHOLDER);
      expect(serialized).toContain('Public KB result');
    });
  });

  describe('McpDiscoveryService Risk-Tier Classification', () => {
    it('classifies Slack MCP tools into READ, WRITE_LOW, WRITE_HIGH, and ADMIN tiers', () => {
      const discovery = new McpDiscoveryService();
      expect(discovery.classifyRiskTier('slack_search_messages', 'Search messages')).toBe('READ');
      expect(discovery.classifyRiskTier('slack_read_channel', 'Read channel history')).toBe('READ');
      expect(discovery.classifyRiskTier('slack_add_reaction', 'Add emoji reaction')).toBe('WRITE_LOW');
      expect(discovery.classifyRiskTier('slack_send_message', 'Send a message to a channel')).toBe('WRITE_HIGH');
      expect(discovery.classifyRiskTier('slack_create_channel', 'Create a new Slack channel')).toBe('ADMIN');
    });
  });

  describe('ApprovalService Payload Integrity & Encryption', () => {
    let approvalService: ApprovalService;

    beforeEach(() => {
      approvalService = new ApprovalService();
    });

    it('produces identical SHA-256 hashes regardless of object key ordering and detects tampering', () => {
      const h1 = approvalService.computePayloadHash({
        connectionId: 'conn-1',
        toolName: 'slack_send_message',
        parameters: { text: 'Hello', channel: 'C123' },
      });
      const h2 = approvalService.computePayloadHash({
        connectionId: 'conn-1',
        toolName: 'slack_send_message',
        parameters: { channel: 'C123', text: 'Hello' },
      });
      const hTampered = approvalService.computePayloadHash({
        connectionId: 'conn-1',
        toolName: 'slack_send_message',
        parameters: { channel: 'C999', text: 'Hello' },
      });

      expect(h1).toBe(h2);
      expect(h1).not.toBe(hTampered);
    });
  });
});

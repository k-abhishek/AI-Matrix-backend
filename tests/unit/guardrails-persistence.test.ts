import { describe, it, expect, vi, beforeEach } from 'vitest';
import { GuardrailsPersistenceService } from '../../src/modules/guardrails/policy/guardrails-persistence.service';
import { SecurityAuditService } from '../../src/modules/guardrails/audit/security-audit.service';
import prisma from '../../src/lib/prisma';
import { ForbiddenError } from '../../src/lib/errors';

describe('Guardrails Persistence (Phase 6)', () => {
  let persistence: GuardrailsPersistenceService;

  beforeEach(() => {
    vi.clearAllMocks();
    persistence = new GuardrailsPersistenceService();
  });

  it('versions GuardrailPolicy and resolves agent override before workspace default', async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const create = vi.fn().mockResolvedValue({
      id: 'pol_2',
      workspaceId: 'ws_1',
      agentId: 'ag_1',
      version: 2,
      isActive: true,
      enabled: true,
      mode: 'LOCAL_ONLY',
    });

    vi.spyOn(prisma.guardrailPolicy, 'findFirst')
      .mockResolvedValueOnce({
        id: 'pol_1',
        workspaceId: 'ws_1',
        agentId: 'ag_1',
        version: 1,
        isActive: true,
        enabled: true,
        mode: 'HYBRID',
        blockThreshold: 'HIGH',
        approvalThreshold: 'MEDIUM',
        failClosedOnProviderError: false,
        failClosedOnPrivilegedOps: true,
        enableAzurePromptShields: true,
        enableSemanticClassifier: false,
        providerTimeoutMs: 3000,
        blockedCategories: ['DIRECT_INJECTION'],
        approvalRequiredTools: [],
      } as any)
      .mockResolvedValueOnce({ version: 1 } as any);

    vi.spyOn(prisma, '$transaction').mockImplementation(async (fn: any) =>
      fn({
        guardrailPolicy: { updateMany, create },
      })
    );

    const created = await persistence.upsertPolicyVersion({
      workspaceId: 'ws_1',
      agentId: 'ag_1',
      createdByUserId: 'u_1',
      policy: { mode: 'LOCAL_ONLY' },
    });

    expect(updateMany).toHaveBeenCalledWith({
      where: { workspaceId: 'ws_1', agentId: 'ag_1', isActive: true },
      data: { isActive: false },
    });
    expect(create).toHaveBeenCalled();
    expect(created.version).toBe(2);
  });

  it('encrypts SecurityProviderConfig API key via CredentialVaultService and masks output', async () => {
    vi.spyOn(prisma.securityProviderConfig, 'findUnique').mockResolvedValue(null);
    const upsertSpy = vi
      .spyOn(prisma.securityProviderConfig, 'upsert')
      .mockImplementation(async ({ create }: any) => ({
        id: 'cfg_1',
        ...create,
        updatedAt: new Date(),
      }));

    const masked = await persistence.upsertProviderConfig({
      workspaceId: 'ws_1',
      providerKey: 'azure-prompt-shields',
      endpoint: 'https://safety.cognitiveservices.azure.com',
      apiKey: 'secret-azure-api-key-xyz',
    });

    expect(masked.hasApiKey).toBe(true);
    expect(JSON.stringify(masked)).not.toContain('secret-azure-api-key-xyz');

    const storedArgs = upsertSpy.mock.calls[0][0].create as any;
    expect(storedArgs.encryptedApiKey).toBeTruthy();
    expect(storedArgs.encryptedApiKey).not.toContain('secret-azure-api-key-xyz');
    expect(storedArgs.apiKeyIv).toBeTruthy();
    expect(storedArgs.apiKeyAuthTag).toBeTruthy();
  });

  it('creates and resolves ToolApproval and rejects expired approvals', async () => {
    const createSpy = vi
      .spyOn(prisma.toolApproval, 'create')
      .mockImplementation(async ({ data }: any) => ({ id: 'appr_1', ...data }));

    const created = await persistence.createToolApproval({
      workspaceId: 'ws_1',
      userId: 'u_1',
      toolName: 'send_email',
      operation: 'WRITE',
      parameters: { to: 'user@example.com' },
    });

    expect(created.status).toBe('PENDING');
    expect((createSpy.mock.calls[0][0].data as any).encryptedParameters).toBeTruthy();

    vi.spyOn(prisma.toolApproval, 'findFirst').mockResolvedValue({
      id: 'appr_expired',
      workspaceId: 'ws_1',
      status: 'PENDING',
      expiresAt: new Date(Date.now() - 1000),
    } as any);
    const updateSpy = vi.spyOn(prisma.toolApproval, 'update').mockResolvedValue({} as any);

    await expect(
      persistence.resolveToolApproval('ws_1', 'appr_expired', 'admin_1', true)
    ).rejects.toThrow(ForbiddenError);
    expect(updateSpy).toHaveBeenCalledWith({
      where: { id: 'appr_expired' },
      data: { status: 'EXPIRED' },
    });
  });

  it('persists SecurityScan and SecurityEvent via SecurityAuditService', async () => {
    const scanCreate = vi.spyOn(prisma.securityScan, 'create').mockResolvedValue({ id: 'scan_1' } as any);
    const eventCreate = vi.spyOn(prisma.securityEvent, 'create').mockResolvedValue({ id: 'evt_1' } as any);

    const audit = new SecurityAuditService();
    await audit.recordEvaluation(
      { workspaceId: 'ws_1', userId: 'u_1', stage: 'USER_INPUT' },
      {
        allowed: false,
        action: 'BLOCK',
        contentHash: 'abc123',
        reason: 'Direct injection',
        risk: {
          riskScore: 0.9,
          riskLevel: 'HIGH',
          categories: ['DIRECT_INJECTION'],
          signals: [
            {
              provider: 'local-deterministic',
              category: 'DIRECT_INJECTION',
              severity: 'HIGH',
              confidence: 0.9,
              description: 'Override',
              matchedSnippet: 'ignore previous',
            },
          ],
          trustLevel: 'USER_INPUT',
          confidence: 0.9,
        },
        providerResults: [],
        evaluatedAt: new Date(),
      }
    );

    expect(scanCreate).toHaveBeenCalledTimes(1);
    expect(eventCreate).toHaveBeenCalledTimes(1);
    expect((eventCreate.mock.calls[0][0].data as any).scanId).toBe('scan_1');
  });
});

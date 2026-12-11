import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app';
import prisma from '../../src/lib/prisma';

describe('Guardrails API Routes (Phase 7)', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    vi.clearAllMocks();
    app = await buildApp();
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  it('rejects unauthenticated requests to /api/guardrails/config', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/guardrails/config',
      headers: { 'x-test-bypass': 'false' },
    });
    expect(res.statusCode).toBe(401);
  });

  it('blocks org:member from mutating guardrails policy or provider credentials', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: '/api/guardrails/policy',
      headers: {
        'x-test-bypass': 'true',
        'x-test-user-id': 'u_member',
        'x-test-org-id': 'org_1',
        'x-test-org-role': 'org:member',
      },
      payload: { policy: { enabled: false } },
    });
    expect(res.statusCode).toBe(403);
  });

  it('allows org:admin to update provider config and never returns plaintext apiKey', async () => {
    vi.spyOn(prisma.securityProviderConfig, 'findUnique').mockResolvedValue(null);
    vi.spyOn(prisma.securityProviderConfig, 'upsert').mockImplementation(async ({ create }: any) => ({
      id: 'cfg_1',
      ...create,
      updatedAt: new Date(),
    }));

    const res = await app.inject({
      method: 'PUT',
      url: '/api/guardrails/providers/azure-prompt-shields',
      headers: {
        'x-test-bypass': 'true',
        'x-test-user-id': 'u_admin',
        'x-test-org-id': 'org_1',
        'x-test-org-role': 'org:admin',
      },
      payload: {
        endpoint: 'https://safety.cognitiveservices.azure.com',
        apiKey: 'secret-azure-key-999',
        timeoutMs: 2500,
      },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.success).toBe(true);
    expect(body.data.hasApiKey).toBe(true);
    expect(JSON.stringify(body)).not.toContain('secret-azure-key-999');
  });

  it('returns workspace config, events, and stats', async () => {
    const cfgRes = await app.inject({
      method: 'GET',
      url: '/api/guardrails/config',
      headers: {
        'x-test-bypass': 'true',
        'x-test-user-id': 'u_1',
        'x-test-org-id': 'org_1',
        'x-test-org-role': 'org:member',
      },
    });
    expect(cfgRes.statusCode).toBe(200);
    expect(cfgRes.json().data.workspaceId).toBe('org_1');

    const statsRes = await app.inject({
      method: 'GET',
      url: '/api/guardrails/stats',
      headers: {
        'x-test-bypass': 'true',
        'x-test-user-id': 'u_1',
        'x-test-org-id': 'org_1',
        'x-test-org-role': 'org:member',
      },
    });
    expect(statsRes.statusCode).toBe(200);
    expect(statsRes.json().data).toHaveProperty('totalScans');
    expect(statsRes.json().data).toHaveProperty('cache');
  });
});

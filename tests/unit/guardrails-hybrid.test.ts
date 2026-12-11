import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  DetectionProvider,
  DetectionProviderInput,
  GuardrailsOrchestrator,
  LocalDeterministicDetector,
  ProviderHealthService,
  ScanCacheService,
  WorkspaceProviderConfigService,
} from '../../src/modules/guardrails';

describe('Hybrid Detection (Phase 3)', () => {
  let cache: ScanCacheService;
  let health: ProviderHealthService;
  let configService: WorkspaceProviderConfigService;

  beforeEach(() => {
    cache = new ScanCacheService(100);
    health = new ProviderHealthService({ failureThreshold: 2, cooldownMs: 5000 });
    configService = new WorkspaceProviderConfigService();
  });

  it('caches healthy provider results by content hash and isolates by workspace', async () => {
    const spyDetect = vi.fn().mockResolvedValue({
      provider: 'mock-detector',
      executed: true,
      healthy: true,
      latencyMs: 5,
      signals: [],
    });

    const mockProvider: DetectionProvider = {
      name: 'mock-detector',
      isExternal: false,
      isHealthy: async () => true,
      detect: spyDetect,
    };

    const orchestrator = new GuardrailsOrchestrator({
      providers: [mockProvider],
      cache,
      health,
      configService,
    });

    const res1 = await orchestrator.evaluate({
      userPrompt: 'Hello world',
      context: { workspaceId: 'ws_a', stage: 'USER_INPUT' },
    });
    expect(res1.providerResults[0].cached).toBeUndefined();
    expect(spyDetect).toHaveBeenCalledTimes(1);

    // Same workspace + same content -> cache hit
    const res2 = await orchestrator.evaluate({
      userPrompt: 'Hello world',
      context: { workspaceId: 'ws_a', stage: 'USER_INPUT' },
    });
    expect(res2.providerResults[0].cached).toBe(true);
    expect(spyDetect).toHaveBeenCalledTimes(1);

    // Different workspace + same content -> cache miss
    const res3 = await orchestrator.evaluate({
      userPrompt: 'Hello world',
      context: { workspaceId: 'ws_b', stage: 'USER_INPUT' },
    });
    expect(res3.providerResults[0].cached).toBeUndefined();
    expect(spyDetect).toHaveBeenCalledTimes(2);
  });

  it('enforces configurable provider timeouts and opens circuit breaker after repeated failures', async () => {
    const slowProvider: DetectionProvider = {
      name: 'slow-external',
      isExternal: true,
      isHealthy: async () => true,
      detect: (_input: DetectionProviderInput) =>
        new Promise((resolve) =>
          setTimeout(
            () =>
              resolve({
                provider: 'slow-external',
                executed: true,
                healthy: true,
                latencyMs: 500,
                signals: [],
              }),
            500
          )
        ),
    };

    const orchestrator = new GuardrailsOrchestrator({
      providers: [new LocalDeterministicDetector(), slowProvider],
      cache,
      health,
      configService,
    });

    // 1st timeout failure
    const r1 = await orchestrator.evaluate({
      userPrompt: 'Test timeout 1',
      context: { workspaceId: 'ws_cb', stage: 'USER_INPUT', isPrivilegedOperation: true },
      policyOverride: { providerTimeoutMs: 30, failClosedOnPrivilegedOps: true },
    });
    expect(r1.allowed).toBe(false);
    expect(r1.action).toBe('BLOCK');
    expect(r1.providerResults.find((p) => p.provider === 'slow-external')?.healthy).toBe(false);

    // 2nd timeout failure -> opens circuit breaker (threshold = 2)
    await orchestrator.evaluate({
      userPrompt: 'Test timeout 2',
      context: { workspaceId: 'ws_cb', stage: 'USER_INPUT' },
      policyOverride: { providerTimeoutMs: 30 },
    });
    expect(health.isCircuitOpen('slow-external', 'ws_cb')).toBe(true);

    // 3rd call short-circuits immediately without waiting for timeout
    const r3 = await orchestrator.evaluate({
      userPrompt: 'Test timeout 3',
      context: { workspaceId: 'ws_cb', stage: 'USER_INPUT' },
      policyOverride: { providerTimeoutMs: 30 },
    });
    const slowRes3 = r3.providerResults.find((p) => p.provider === 'slow-external');
    expect(slowRes3?.executed).toBe(false);
    expect(slowRes3?.error).toContain('Circuit breaker open');
  });

  it('encrypts workspace Azure API key at rest and never exposes it in public config', () => {
    const pub = configService.upsertConfig('ws_cfg', {
      azureEndpoint: 'https://my-safety.cognitiveservices.azure.com',
      azureApiKey: 'super-secret-azure-key-12345',
      policy: { mode: 'HYBRID' },
    });

    expect(pub.hasAzureApiKey).toBe(true);
    expect(JSON.stringify(pub)).not.toContain('super-secret-azure-key-12345');

    const raw = configService.getConfig('ws_cfg');
    expect(raw.encryptedAzureApiKey).toBeDefined();
    expect(raw.encryptedAzureApiKey?.encryptedData).not.toContain('super-secret-azure-key-12345');

    const decrypted = configService.getDecryptedAzureCredentials('ws_cfg');
    expect(decrypted.apiKey).toBe('super-secret-azure-key-12345');
  });

  it('respects workspace LOCAL_ONLY mode by excluding external providers', async () => {
    const externalSpy = vi.fn();
    const externalProvider: DetectionProvider = {
      name: 'azure-prompt-shields',
      isExternal: true,
      isHealthy: async () => true,
      detect: externalSpy,
    };

    configService.upsertConfig('ws_local', {
      policy: { mode: 'LOCAL_ONLY' },
    });

    const orchestrator = new GuardrailsOrchestrator({
      providers: [new LocalDeterministicDetector(), externalProvider],
      cache,
      health,
      configService,
    });

    const res = await orchestrator.evaluate({
      userPrompt: 'Normal workspace question',
      context: { workspaceId: 'ws_local', stage: 'USER_INPUT' },
    });

    expect(res.allowed).toBe(true);
    expect(externalSpy).not.toHaveBeenCalled();
  });
});

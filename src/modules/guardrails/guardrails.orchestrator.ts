import {
  DetectionProvider,
  DetectionProviderInput,
  EvaluateInput,
  GuardrailEvaluationResult,
  GuardrailPolicyConfig,
  GuardrailsOrchestratorDeps,
  ProviderScanResult,
} from '../../types/guardrails.types';
import localDeterministicDetector from './detection/local-deterministic.detector';
import azurePromptShieldsProvider, {
  AzurePromptShieldsProvider,
} from './detection/azure-prompt-shields.provider';
import semanticClassifierProvider from './detection/semantic-classifier.provider';
import scanCacheService, { ScanCacheService } from './detection/scan-cache.service';
import providerHealthService, {
  ProviderHealthService,
} from './detection/provider-health.service';
import trustClassifierService from './policy/trust-classifier.service';
import riskAssessmentService from './policy/risk-assessment.service';
import policyEngineService from './policy/policy-engine.service';
import workspaceProviderConfigService, {
  WorkspaceProviderConfigService,
} from './policy/workspace-provider-config.service';
import securityAuditService from './audit/security-audit.service';

export interface ExtendedGuardrailsOrchestratorDeps extends GuardrailsOrchestratorDeps {
  cache?: ScanCacheService;
  health?: ProviderHealthService;
  configService?: WorkspaceProviderConfigService;
}

export class GuardrailsOrchestrator {
  private readonly providers: DetectionProvider[];
  private readonly useDefaultProviders: boolean;
  private readonly cache: ScanCacheService;
  private readonly health: ProviderHealthService;
  private readonly configService: WorkspaceProviderConfigService;

  constructor(deps: ExtendedGuardrailsOrchestratorDeps = {}) {
    this.useDefaultProviders = !deps.providers;
    this.providers = deps.providers || [
      localDeterministicDetector,
      azurePromptShieldsProvider,
      semanticClassifierProvider,
    ];
    this.cache = deps.cache || scanCacheService;
    this.health = deps.health || providerHealthService;
    this.configService = deps.configService || workspaceProviderConfigService;
  }

  async evaluate(input: EvaluateInput): Promise<GuardrailEvaluationResult> {
    const wsConfig = this.configService.getConfig(input.context.workspaceId);
    const policy: GuardrailPolicyConfig = {
      ...wsConfig.policy,
      ...(input.policyOverride || {}),
    };

    const trustLevel = trustClassifierService.classify(input.context);
    const rawCombined = [input.userPrompt || '', ...(input.documents || [])].join('\n');
    const contentHash = securityAuditService.hashContent(rawCombined);

    if (!policy.enabled) {
      return {
        allowed: true,
        action: 'ALLOW',
        contentHash,
        risk: {
          riskScore: 0,
          riskLevel: 'NONE',
          categories: [],
          signals: [],
          trustLevel,
          confidence: 1,
        },
        providerResults: [],
        evaluatedAt: new Date(),
      };
    }

    const activeProviders = this.selectProviders(policy, input.context.workspaceId);

    const providerResults: ProviderScanResult[] = await Promise.all(
      activeProviders.map((provider) =>
        this.runProviderWithSafeguards(provider, {
          userPrompt: input.userPrompt,
          documents: input.documents,
          stage: input.context.stage,
          trustLevel,
          workspaceId: input.context.workspaceId,
          timeoutMs:
            provider.name === 'semantic-classifier'
              ? wsConfig.semanticTimeoutMs
              : policy.providerTimeoutMs,
        }, contentHash, wsConfig.cacheEnabled, wsConfig.cacheTtlMs)
      )
    );

    const risk = riskAssessmentService.assess(providerResults, trustLevel);
    const decision = policyEngineService.evaluate(
      policy,
      risk,
      input.context,
      providerResults
    );

    const sanitizedText =
      decision.action === 'SANITIZE'
        ? '[CONTENT_REDACTED_BY_GUARDRAILS: Potential indirect prompt injection or unsafe instructions detected]'
        : undefined;

    const result: GuardrailEvaluationResult = {
      allowed: decision.allowed,
      action: decision.action,
      sanitizedText,
      reason: decision.reason,
      contentHash,
      risk,
      providerResults,
      evaluatedAt: new Date(),
    };

    await securityAuditService.recordEvaluation(input.context, result);
    return result;
  }

  private async runProviderWithSafeguards(
    provider: DetectionProvider,
    providerInput: DetectionProviderInput,
    contentHash: string,
    cacheEnabled: boolean,
    cacheTtlMs: number
  ): Promise<ProviderScanResult> {
    const cacheKey = this.cache.buildKey({
      workspaceId: providerInput.workspaceId,
      provider: provider.name,
      stage: providerInput.stage,
      trustLevel: providerInput.trustLevel,
      contentHash,
    });

    if (cacheEnabled) {
      const cached = this.cache.get(cacheKey);
      if (cached) {
        return cached;
      }
    }

    if (this.health.isCircuitOpen(provider.name, providerInput.workspaceId)) {
      return {
        provider: provider.name,
        executed: false,
        healthy: false,
        latencyMs: 0,
        signals: [],
        error: `Circuit breaker open for provider '${provider.name}'`,
      };
    }

    const timeoutMs = providerInput.timeoutMs ?? 3000;
    const start = Date.now();

    try {
      const result = await Promise.race([
        provider.detect(providerInput),
        new Promise<ProviderScanResult>((_, reject) =>
          setTimeout(
            () => reject(new Error(`Provider '${provider.name}' timed out after ${timeoutMs}ms`)),
            timeoutMs
          )
        ),
      ]);

      if (result.executed && !result.healthy) {
        this.health.recordFailure(provider.name, providerInput.workspaceId, result.error);
      } else if (result.executed && result.healthy) {
        this.health.recordSuccess(provider.name, providerInput.workspaceId);
        if (cacheEnabled) {
          this.cache.set(cacheKey, result, cacheTtlMs);
        }
      }

      return result;
    } catch (err: any) {
      this.health.recordFailure(provider.name, providerInput.workspaceId, err?.message);
      return {
        provider: provider.name,
        executed: true,
        healthy: false,
        latencyMs: Date.now() - start,
        signals: [],
        error: err?.message || `Provider '${provider.name}' failed`,
      };
    }
  }

  private selectProviders(
    policy: GuardrailPolicyConfig,
    workspaceId: string
  ): DetectionProvider[] {
    return this.providers
      .filter((provider) => {
        if (policy.mode === 'LOCAL_ONLY' && provider.isExternal) {
          return false;
        }
        if (provider.name === 'azure-prompt-shields' && !policy.enableAzurePromptShields) {
          return false;
        }
        if (provider.name === 'semantic-classifier' && !policy.enableSemanticClassifier) {
          return false;
        }
        return true;
      })
      .map((provider) => {
        // When using default singleton Azure provider, bind workspace-specific decrypted credentials if configured
        if (this.useDefaultProviders && provider.name === 'azure-prompt-shields') {
          const creds = this.configService.getDecryptedAzureCredentials(workspaceId);
          if (creds.endpoint && creds.apiKey) {
            return new AzurePromptShieldsProvider({
              endpoint: creds.endpoint,
              apiKey: creds.apiKey,
              apiVersion: creds.apiVersion,
              timeoutMs: policy.providerTimeoutMs,
            });
          }
        }
        return provider;
      });
  }
}

export const guardrailsOrchestrator = new GuardrailsOrchestrator();
export default guardrailsOrchestrator;

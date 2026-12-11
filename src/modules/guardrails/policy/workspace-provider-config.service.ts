import credentialVaultService from '../../../lib/vault/credential-vault.service';
import {
  GuardrailPolicyConfig,
  PublicWorkspaceGuardrailsConfig,
  WorkspaceGuardrailsConfig,
} from '../../../types/guardrails.types';
import { DEFAULT_GUARDRAIL_POLICY } from './policy-engine.service';

export interface UpdateWorkspaceGuardrailsConfigInput {
  policy?: Partial<GuardrailPolicyConfig>;
  azureEndpoint?: string | null;
  azureApiKey?: string | null;
  azureApiVersion?: string | null;
  cacheEnabled?: boolean;
  cacheTtlMs?: number;
  semanticTimeoutMs?: number;
}

export class WorkspaceProviderConfigService {
  private configs = new Map<string, WorkspaceGuardrailsConfig>();

  getConfig(workspaceId: string): WorkspaceGuardrailsConfig {
    const existing = this.configs.get(workspaceId);
    if (existing) {
      return existing;
    }

    return {
      workspaceId,
      policy: { ...DEFAULT_GUARDRAIL_POLICY },
      azureEndpoint: process.env.AZURE_CONTENT_SAFETY_ENDPOINT || undefined,
      azureApiVersion: process.env.AZURE_CONTENT_SAFETY_API_VERSION || '2024-09-01',
      cacheEnabled: true,
      cacheTtlMs: 5 * 60 * 1000,
      semanticTimeoutMs: 4000,
      updatedAt: new Date(0),
    };
  }

  upsertConfig(
    workspaceId: string,
    input: UpdateWorkspaceGuardrailsConfigInput
  ): PublicWorkspaceGuardrailsConfig {
    const current = this.getConfig(workspaceId);
    const updatedPolicy: GuardrailPolicyConfig = {
      ...current.policy,
      ...(input.policy || {}),
    };

    let encryptedAzureApiKey = current.encryptedAzureApiKey;
    if (input.azureApiKey === null) {
      encryptedAzureApiKey = undefined;
    } else if (typeof input.azureApiKey === 'string' && input.azureApiKey.trim()) {
      encryptedAzureApiKey = credentialVaultService.encrypt(input.azureApiKey.trim());
    }

    const next: WorkspaceGuardrailsConfig = {
      workspaceId,
      policy: updatedPolicy,
      azureEndpoint:
        input.azureEndpoint === null
          ? undefined
          : input.azureEndpoint?.trim() || current.azureEndpoint,
      encryptedAzureApiKey,
      azureApiVersion:
        input.azureApiVersion === null
          ? undefined
          : input.azureApiVersion?.trim() || current.azureApiVersion,
      cacheEnabled: input.cacheEnabled ?? current.cacheEnabled,
      cacheTtlMs: input.cacheTtlMs ?? current.cacheTtlMs,
      semanticTimeoutMs: input.semanticTimeoutMs ?? current.semanticTimeoutMs,
      updatedAt: new Date(),
    };

    this.configs.set(workspaceId, next);
    return this.toPublicConfig(next);
  }

  getDecryptedAzureCredentials(workspaceId: string): {
    endpoint?: string;
    apiKey?: string;
    apiVersion?: string;
  } {
    const cfg = this.getConfig(workspaceId);
    let apiKey: string | undefined;
    if (cfg.encryptedAzureApiKey) {
      apiKey = credentialVaultService.decryptRaw(cfg.encryptedAzureApiKey);
    } else if (process.env.AZURE_CONTENT_SAFETY_KEY) {
      apiKey = process.env.AZURE_CONTENT_SAFETY_KEY;
    }

    return {
      endpoint: cfg.azureEndpoint || process.env.AZURE_CONTENT_SAFETY_ENDPOINT || undefined,
      apiKey,
      apiVersion: cfg.azureApiVersion || '2024-09-01',
    };
  }

  getPublicConfig(workspaceId: string): PublicWorkspaceGuardrailsConfig {
    return this.toPublicConfig(this.getConfig(workspaceId));
  }

  private toPublicConfig(cfg: WorkspaceGuardrailsConfig): PublicWorkspaceGuardrailsConfig {
    return {
      workspaceId: cfg.workspaceId,
      policy: cfg.policy,
      azureEndpoint: cfg.azureEndpoint,
      hasAzureApiKey: Boolean(cfg.encryptedAzureApiKey || process.env.AZURE_CONTENT_SAFETY_KEY),
      azureApiVersion: cfg.azureApiVersion,
      cacheEnabled: cfg.cacheEnabled,
      cacheTtlMs: cfg.cacheTtlMs,
      semanticTimeoutMs: cfg.semanticTimeoutMs,
      updatedAt: cfg.updatedAt,
    };
  }

  clear(): void {
    this.configs.clear();
  }
}

export const workspaceProviderConfigService = new WorkspaceProviderConfigService();
export default workspaceProviderConfigService;

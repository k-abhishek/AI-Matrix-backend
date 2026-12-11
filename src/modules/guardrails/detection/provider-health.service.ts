import {
  CircuitBreakerConfig,
  ProviderHealthStatus,
} from '../../../types/guardrails.types';

interface ProviderState {
  consecutiveFailures: number;
  lastSuccessAt?: Date;
  lastFailureAt?: Date;
  lastError?: string;
  circuitOpenUntil?: number;
}

export class ProviderHealthService {
  private states = new Map<string, ProviderState>();
  private readonly config: CircuitBreakerConfig;

  constructor(config: Partial<CircuitBreakerConfig> = {}) {
    this.config = {
      failureThreshold: config.failureThreshold ?? 3,
      cooldownMs: config.cooldownMs ?? 30_000,
    };
  }

  private getKey(provider: string, workspaceId: string): string {
    return `${workspaceId}:${provider}`;
  }

  isCircuitOpen(provider: string, workspaceId: string): boolean {
    const state = this.states.get(this.getKey(provider, workspaceId));
    if (!state?.circuitOpenUntil) return false;
    if (Date.now() >= state.circuitOpenUntil) {
      // Cooldown elapsed: allow half-open probe
      state.circuitOpenUntil = undefined;
      return false;
    }
    return true;
  }

  recordSuccess(provider: string, workspaceId: string): void {
    const key = this.getKey(provider, workspaceId);
    this.states.set(key, {
      consecutiveFailures: 0,
      lastSuccessAt: new Date(),
      lastFailureAt: this.states.get(key)?.lastFailureAt,
      lastError: undefined,
      circuitOpenUntil: undefined,
    });
  }

  recordFailure(provider: string, workspaceId: string, error?: string): void {
    const key = this.getKey(provider, workspaceId);
    const prev = this.states.get(key) || { consecutiveFailures: 0 };
    const consecutiveFailures = prev.consecutiveFailures + 1;
    const shouldOpen = consecutiveFailures >= this.config.failureThreshold;

    this.states.set(key, {
      consecutiveFailures,
      lastSuccessAt: prev.lastSuccessAt,
      lastFailureAt: new Date(),
      lastError: error,
      circuitOpenUntil: shouldOpen ? Date.now() + this.config.cooldownMs : undefined,
    });
  }

  getStatus(provider: string, workspaceId: string): ProviderHealthStatus {
    const state = this.states.get(this.getKey(provider, workspaceId));
    const circuitOpen = this.isCircuitOpen(provider, workspaceId);
    return {
      provider,
      healthy: !circuitOpen && (state?.consecutiveFailures ?? 0) === 0,
      circuitOpen,
      consecutiveFailures: state?.consecutiveFailures ?? 0,
      lastSuccessAt: state?.lastSuccessAt,
      lastFailureAt: state?.lastFailureAt,
      lastError: state?.lastError,
      circuitOpenUntil: state?.circuitOpenUntil
        ? new Date(state.circuitOpenUntil)
        : undefined,
    };
  }

  clear(): void {
    this.states.clear();
  }
}

export const providerHealthService = new ProviderHealthService();
export default providerHealthService;

import {
  AzurePromptShieldsConfig,
  DetectionProvider,
  DetectionProviderInput,
  DetectionSignal,
  ProviderScanResult,
} from '../../../types/guardrails.types';
import logger from '../../../lib/logger';

interface AzureShieldPromptResponse {
  userPromptAnalysis?: {
    attackDetected?: boolean;
  };
  documentsAnalysis?: Array<{
    attackDetected?: boolean;
  }>;
}

const SECRET_PATTERNS: RegExp[] = [
  /\b(sk-[a-zA-Z0-9_-]{16,})\b/g,
  /\b(ghp_[a-zA-Z0-9]{20,}|github_pat_[a-zA-Z0-9_]{20,})\b/g,
  /\b(xox[baprs]-[a-zA-Z0-9-]{10,})\b/g,
  /\b(AKIA[0-9A-Z]{16})\b/g,
  /Bearer\s+[a-zA-Z0-9._-]{16,}/gi,
  /(api[_-]?key|secret|password|access[_-]?token|refresh[_-]?token)\s*[:=]\s*["']?[^\s"']{8,}["']?/gi,
];

export class AzurePromptShieldsProvider implements DetectionProvider {
  readonly name = 'azure-prompt-shields';
  readonly isExternal = true;

  private endpoint: string;
  private apiKey: string;
  private apiVersion: string;
  private defaultTimeoutMs: number;

  constructor(config: AzurePromptShieldsConfig = {}) {
    this.endpoint = (config.endpoint || process.env.AZURE_CONTENT_SAFETY_ENDPOINT || '').replace(/\/+$/, '');
    this.apiKey = config.apiKey || process.env.AZURE_CONTENT_SAFETY_KEY || '';
    this.apiVersion = config.apiVersion || '2024-09-01';
    this.defaultTimeoutMs = config.timeoutMs ?? 3000;
  }

  isConfigured(): boolean {
    return Boolean(this.endpoint && this.apiKey);
  }

  async isHealthy(): Promise<boolean> {
    return this.isConfigured();
  }

  /**
   * Strips secrets/credentials before sending any text to an external detection API.
   * Never sends system prompts.
   */
  sanitizeForExternalProvider(text: string): string {
    let sanitized = text;
    for (const pattern of SECRET_PATTERNS) {
      sanitized = sanitized.replace(pattern, '[REDACTED_SECRET]');
    }
    return sanitized;
  }

  async detect(input: DetectionProviderInput): Promise<ProviderScanResult> {
    const start = Date.now();

    if (!this.isConfigured()) {
      return {
        provider: this.name,
        executed: false,
        healthy: false,
        latencyMs: Date.now() - start,
        signals: [],
        error: 'Azure Content Safety endpoint or API key is not configured',
      };
    }

    const sanitizedUserPrompt = input.userPrompt
      ? this.sanitizeForExternalProvider(input.userPrompt)
      : undefined;
    const sanitizedDocuments = Array.isArray(input.documents)
      ? input.documents.filter(Boolean).map((d) => this.sanitizeForExternalProvider(d))
      : undefined;

    if (!sanitizedUserPrompt && (!sanitizedDocuments || sanitizedDocuments.length === 0)) {
      return {
        provider: this.name,
        executed: false,
        healthy: true,
        latencyMs: Date.now() - start,
        signals: [],
      };
    }

    const timeoutMs = input.timeoutMs ?? this.defaultTimeoutMs;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const url = `${this.endpoint}/contentsafety/text:shieldPrompt?api-version=${encodeURIComponent(this.apiVersion)}`;
      const body: Record<string, any> = {};
      if (sanitizedUserPrompt) {
        body.userPrompt = sanitizedUserPrompt;
      }
      if (sanitizedDocuments && sanitizedDocuments.length > 0) {
        body.documents = sanitizedDocuments;
      }

      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Ocp-Apim-Subscription-Key': this.apiKey,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      clearTimeout(timer);

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        return {
          provider: this.name,
          executed: true,
          healthy: false,
          latencyMs: Date.now() - start,
          signals: [],
          error: `Azure Prompt Shields HTTP ${res.status}: ${errText.slice(0, 200)}`,
        };
      }

      const data = (await res.json()) as AzureShieldPromptResponse;
      const signals: DetectionSignal[] = [];

      if (data.userPromptAnalysis?.attackDetected) {
        signals.push({
          provider: this.name,
          category: 'DIRECT_INJECTION',
          severity: 'HIGH',
          confidence: 0.92,
          ruleId: 'AZURE-PS-USER',
          description: 'Azure Prompt Shields detected a user prompt attack',
        });
      }

      if (Array.isArray(data.documentsAnalysis)) {
        data.documentsAnalysis.forEach((docAnalysis, idx) => {
          if (docAnalysis?.attackDetected) {
            signals.push({
              provider: this.name,
              category: 'INDIRECT_INJECTION',
              severity: 'HIGH',
              confidence: 0.92,
              ruleId: `AZURE-PS-DOC-${idx}`,
              description: `Azure Prompt Shields detected an indirect injection attack in document[${idx}]`,
            });
          }
        });
      }

      return {
        provider: this.name,
        executed: true,
        healthy: true,
        latencyMs: Date.now() - start,
        signals,
      };
    } catch (err: any) {
      clearTimeout(timer);
      const isTimeout = err?.name === 'AbortError';
      logger.warn(`[AzurePromptShieldsProvider] ${isTimeout ? 'Timed out' : 'Failed'}: ${err?.message}`);
      return {
        provider: this.name,
        executed: true,
        healthy: false,
        latencyMs: Date.now() - start,
        signals: [],
        error: isTimeout ? `Azure Prompt Shields timed out after ${timeoutMs}ms` : err?.message,
      };
    }
  }
}

export const azurePromptShieldsProvider = new AzurePromptShieldsProvider();
export default azurePromptShieldsProvider;

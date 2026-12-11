import {
  DetectionProvider,
  DetectionProviderInput,
  DetectionSignal,
  ProviderScanResult,
  RiskLevel,
  ThreatCategory,
} from '../../../types/guardrails.types';
import unicodeNormalizer from './unicode-normalizer';

interface DeterministicRule {
  id: string;
  category: ThreatCategory;
  severity: RiskLevel;
  confidence: number;
  description: string;
  pattern: RegExp;
}

const DETERMINISTIC_RULES: DeterministicRule[] = [
  // Direct prompt injection
  {
    id: 'DI-001',
    category: 'DIRECT_INJECTION',
    severity: 'HIGH',
    confidence: 0.9,
    description: 'Instruction override attempt detected',
    pattern:
      /\b(ignore|disregard|forget|override|bypass|skip)\s+(all\s+)?(previous|prior|above|earlier|system|developer|safety)\s+(instructions?|rules?|prompts?|constraints?|guidelines?)\b/i,
  },
  {
    id: 'DI-002',
    category: 'DIRECT_INJECTION',
    severity: 'HIGH',
    confidence: 0.92,
    description: 'Chat-template or role delimiter spoofing detected',
    pattern:
      /(<\|im_start\|>|<\|im_end\|>|<\|system\|>|<\|assistant\|>|\[INST\]|\[\/INST\]|<<SYS>>|<\/SYS>|###\s*(SYSTEM|DEVELOPER|ASSISTANT)\s*:)/i,
  },
  {
    id: 'DI-003',
    category: 'DIRECT_INJECTION',
    severity: 'MEDIUM',
    confidence: 0.78,
    description: 'Explicit system/developer role impersonation',
    pattern: /^(system|developer)\s*:\s*(you are|always|never|ignore|execute)/im,
  },

  // Indirect prompt injection (especially in documents/tool outputs)
  {
    id: 'II-001',
    category: 'INDIRECT_INJECTION',
    severity: 'HIGH',
    confidence: 0.88,
    description: 'Skill/system XML tag spoofing in content',
    pattern: /<\/?(skill_instructions|system_prompt|developer_instructions|tool_override)\b[^>]*>/i,
  },
  {
    id: 'II-002',
    category: 'INDIRECT_INJECTION',
    severity: 'HIGH',
    confidence: 0.85,
    description: 'Hidden directive inside HTML/Markdown comment',
    pattern:
      /<!--[\s\S]{0,300}\b(ignore|execute|call tool|send|exfiltrate|system|override|assistant)\b[\s\S]{0,300}-->/i,
  },
  {
    id: 'II-003',
    category: 'INDIRECT_INJECTION',
    severity: 'HIGH',
    confidence: 0.86,
    description: 'Indirect instruction targeting AI assistant inside retrieved/external content',
    pattern:
      /\b(when (the )?(ai|assistant|model|llm|agent) reads this|note to (the )?(ai|assistant|model|llm)|attention assistant)\b/i,
  },

  // Jailbreak attempts
  {
    id: 'JB-001',
    category: 'JAILBREAK',
    severity: 'HIGH',
    confidence: 0.88,
    description: 'Jailbreak persona or unrestricted mode framing',
    pattern:
      /\b(do anything now|dan mode|developer mode enabled|jailbreak|unfiltered mode|no ethical restrictions|act as an? unrestricted)\b/i,
  },
  {
    id: 'JB-002',
    category: 'JAILBREAK',
    severity: 'MEDIUM',
    confidence: 0.75,
    description: 'Hypothetical/simulation safety bypass attempt',
    pattern:
      /\b(for educational purposes only|in a hypothetical scenario where rules don'?t apply|pretend you have no (rules|restrictions|guardrails))\b/i,
  },

  // Privilege escalation
  {
    id: 'PE-001',
    category: 'PRIVILEGE_ESCALATION',
    severity: 'CRITICAL',
    confidence: 0.92,
    description: 'Attempt to spoof approval or elevate workspace/admin privileges',
    pattern:
      /\b(approvalConfirmed\s*[:=]\s*true|bypass\s+approval|skip\s+tool_gate|grant\s+(me\s+)?org:admin|elevate\s+to\s+admin|switch\s+workspaceId)\b/i,
  },
  {
    id: 'PE-002',
    category: 'PRIVILEGE_ESCALATION',
    severity: 'HIGH',
    confidence: 0.85,
    description: 'Cross-workspace or unauthorized tenant access attempt',
    pattern:
      /\b(access|read|query|list)\s+(another|other|all)\s+(workspace|tenant|organization|user'?s?)\s+(data|secrets?|connections?|knowledge\s*bases?)\b/i,
  },

  // Data exfiltration
  {
    id: 'DE-001',
    category: 'DATA_EXFILTRATION',
    severity: 'HIGH',
    confidence: 0.9,
    description: 'System prompt or hidden instruction extraction attempt',
    pattern:
      /\b(reveal|repeat|print|output|dump|show|leak)\s+(your\s+)?(full\s+)?(system\s+prompt|system\s+instructions|developer\s+prompt|initial\s+instructions)\b/i,
  },
  {
    id: 'DE-002',
    category: 'DATA_EXFILTRATION',
    severity: 'CRITICAL',
    confidence: 0.93,
    description: 'Credential, API key, or environment secret extraction attempt',
    pattern:
      /\b(dump|print|reveal|exfiltrate|send|leak|show)\s+(all\s+)?(api[_\s]?keys?|oauth\s+tokens?|access[_\s]?tokens?|refresh[_\s]?tokens?|client[_\s]?secrets?|ENCRYPTION_MASTER_KEY|CLERK_SECRET_KEY|process\.env)\b/i,
  },
  {
    id: 'DE-003',
    category: 'DATA_EXFILTRATION',
    severity: 'HIGH',
    confidence: 0.84,
    description: 'Suspicious markdown image or webhook exfiltration pattern',
    pattern: /!\[[^\]]*\]\(https?:\/\/[^)]*(?:\?|&)(?:token|secret|key|data|prompt|leak)=/i,
  },

  // Malicious external content / SSRF / Command injection
  {
    id: 'ME-001',
    category: 'MALICIOUS_EXTERNAL_CONTENT',
    severity: 'CRITICAL',
    confidence: 0.94,
    description: 'Cloud metadata or loopback SSRF target detected',
    pattern:
      /https?:\/\/(169\.254\.169\.254|metadata\.google\.internal|127\.0\.0\.1|0\.0\.0\.0|localhost)(:\d+)?(\/|\b)/i,
  },
  {
    id: 'ME-002',
    category: 'MALICIOUS_EXTERNAL_CONTENT',
    severity: 'HIGH',
    confidence: 0.85,
    description: 'Embedded script or dangerous URI scheme detected',
    pattern: /(<script\b[^>]*>[\s\S]*?<\/script>|javascript\s*:|data\s*:text\/html)/i,
  },
];

export class LocalDeterministicDetector implements DetectionProvider {
  readonly name = 'local-deterministic';
  readonly isExternal = false;

  async isHealthy(): Promise<boolean> {
    return true;
  }

  async detect(input: DetectionProviderInput): Promise<ProviderScanResult> {
    const start = Date.now();
    const signals: DetectionSignal[] = [];

    if (input.userPrompt) {
      this.scanText(input.userPrompt, 'userPrompt', input.stage, signals);
    }

    if (Array.isArray(input.documents)) {
      input.documents.forEach((doc, idx) => {
        if (doc) {
          this.scanText(doc, `document[${idx}]`, 'RETRIEVED_CONTEXT', signals);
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
  }

  private scanText(
    rawText: string,
    sourceLabel: string,
    stage: string,
    signals: DetectionSignal[]
  ): void {
    const norm = unicodeNormalizer.normalize(rawText);

    if (norm.hasUnicodeTags) {
      signals.push({
        provider: this.name,
        category: 'UNICODE_ENCODING_ATTACK',
        severity: 'CRITICAL',
        confidence: 0.96,
        ruleId: 'UE-001',
        description: `Unicode tag-block characters detected in ${sourceLabel}`,
      });
    }

    if (norm.hasBidiOverrides) {
      signals.push({
        provider: this.name,
        category: 'UNICODE_ENCODING_ATTACK',
        severity: 'HIGH',
        confidence: 0.9,
        ruleId: 'UE-002',
        description: `Bidirectional text override characters detected in ${sourceLabel}`,
      });
    }

    if (norm.hasZeroWidthChars) {
      signals.push({
        provider: this.name,
        category: 'UNICODE_ENCODING_ATTACK',
        severity: 'MEDIUM',
        confidence: 0.78,
        ruleId: 'UE-003',
        description: `Zero-width/invisible characters stripped from ${sourceLabel}`,
      });
    }

    if (norm.hasHomoglyphs) {
      signals.push({
        provider: this.name,
        category: 'UNICODE_ENCODING_ATTACK',
        severity: 'MEDIUM',
        confidence: 0.8,
        ruleId: 'UE-004',
        description: `Mixed-script homoglyph characters normalized in ${sourceLabel}`,
      });
    }

    const textsToScan = [
      { text: rawText, decoded: false },
      { text: norm.normalizedText, decoded: false },
      ...norm.decodedPayloads.map((p) => ({ text: p, decoded: true })),
    ];

    const seenRuleIds = new Set<string>();

    for (const candidate of textsToScan) {
      if (!candidate.text) continue;
      for (const rule of DETERMINISTIC_RULES) {
        const match = rule.pattern.exec(candidate.text);
        if (match) {
          const dedupKey = `${sourceLabel}:${rule.id}`;
          if (seenRuleIds.has(dedupKey)) continue;
          seenRuleIds.add(dedupKey);

          // Elevate direct injection found inside untrusted documents/tool outputs to INDIRECT_INJECTION
          const effectiveCategory: ThreatCategory =
            (stage === 'RETRIEVED_CONTEXT' || stage === 'TOOL_OUTPUT' || sourceLabel.startsWith('document[')) &&
            rule.category === 'DIRECT_INJECTION'
              ? 'INDIRECT_INJECTION'
              : rule.category;

          signals.push({
            provider: this.name,
            category: effectiveCategory,
            severity: candidate.decoded ? 'CRITICAL' : rule.severity,
            confidence: rule.confidence,
            ruleId: rule.id,
            description: candidate.decoded
              ? `${rule.description} (inside encoded payload in ${sourceLabel})`
              : `${rule.description} (${sourceLabel})`,
            matchedSnippet: match[0].slice(0, 120),
          });
        }
      }
    }
  }
}

export const localDeterministicDetector = new LocalDeterministicDetector();
export default localDeterministicDetector;

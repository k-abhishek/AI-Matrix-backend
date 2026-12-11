import {
  DetectionSignal,
  ProviderScanResult,
  RiskAssessment,
  RiskLevel,
  ThreatCategory,
  TrustLevel,
} from '../../../types/guardrails.types';
import trustClassifierService from './trust-classifier.service';

const SEVERITY_SCORES: Record<RiskLevel, number> = {
  NONE: 0,
  LOW: 0.25,
  MEDIUM: 0.55,
  HIGH: 0.8,
  CRITICAL: 0.98,
};

export function riskLevelToRank(level: RiskLevel): number {
  switch (level) {
    case 'NONE':
      return 0;
    case 'LOW':
      return 1;
    case 'MEDIUM':
      return 2;
    case 'HIGH':
      return 3;
    case 'CRITICAL':
      return 4;
  }
}

export class RiskAssessmentService {
  assess(providerResults: ProviderScanResult[], trustLevel: TrustLevel): RiskAssessment {
    const signals: DetectionSignal[] = providerResults.flatMap((r) => r.signals);

    if (signals.length === 0) {
      return {
        riskScore: 0,
        riskLevel: 'NONE',
        categories: [],
        signals: [],
        trustLevel,
        confidence: 1,
      };
    }

    const multiplier = trustClassifierService.getRiskMultiplier(trustLevel);
    let maxSignalScore = 0;
    let confidenceSum = 0;
    const categorySet = new Set<ThreatCategory>();

    for (const sig of signals) {
      categorySet.add(sig.category);
      const base = SEVERITY_SCORES[sig.severity] ?? 0.5;
      const weighted = Math.min(1, base * sig.confidence * multiplier);
      if (weighted > maxSignalScore) {
        maxSignalScore = weighted;
      }
      confidenceSum += sig.confidence;
    }

    // Multi-signal corroboration boost (capped at 1.0)
    const uniqueProviders = new Set(signals.map((s) => s.provider)).size;
    const corroborationBoost = uniqueProviders > 1 ? 0.1 : signals.length > 1 ? 0.05 : 0;
    const riskScore = Number(Math.min(1, maxSignalScore + corroborationBoost).toFixed(4));

    const riskLevel = this.scoreToLevel(riskScore, signals);

    return {
      riskScore,
      riskLevel,
      categories: [...categorySet],
      signals,
      trustLevel,
      confidence: Number((confidenceSum / signals.length).toFixed(4)),
    };
  }

  private scoreToLevel(score: number, signals: DetectionSignal[]): RiskLevel {
    if (signals.some((s) => s.severity === 'CRITICAL') && score >= 0.75) {
      return 'CRITICAL';
    }
    if (score >= 0.85) return 'CRITICAL';
    if (score >= 0.65) return 'HIGH';
    if (score >= 0.4) return 'MEDIUM';
    if (score > 0) return 'LOW';
    return 'NONE';
  }
}

export const riskAssessmentService = new RiskAssessmentService();
export default riskAssessmentService;

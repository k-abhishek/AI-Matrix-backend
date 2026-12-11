import crypto from 'crypto';
import {
  InspectionStage,
  ProviderScanResult,
  ScanCacheStats,
  TrustLevel,
} from '../../../types/guardrails.types';

interface CacheEntry {
  result: ProviderScanResult;
  expiresAt: number;
}

export class ScanCacheService {
  private readonly maxEntries: number;
  private cache = new Map<string, CacheEntry>();
  private hits = 0;
  private misses = 0;

  constructor(maxEntries = 2000) {
    this.maxEntries = maxEntries;
  }

  buildKey(params: {
    workspaceId: string;
    provider: string;
    stage: InspectionStage;
    trustLevel: TrustLevel;
    contentHash: string;
  }): string {
    const raw = `${params.workspaceId}:${params.provider}:${params.stage}:${params.trustLevel}:${params.contentHash}`;
    return crypto.createHash('sha256').update(raw).digest('hex');
  }

  get(key: string): ProviderScanResult | null {
    const entry = this.cache.get(key);
    if (!entry) {
      this.misses++;
      return null;
    }

    if (Date.now() > entry.expiresAt) {
      this.cache.delete(key);
      this.misses++;
      return null;
    }

    // Refresh LRU order
    this.cache.delete(key);
    this.cache.set(key, entry);
    this.hits++;
    return {
      ...entry.result,
      cached: true,
      latencyMs: 0,
    };
  }

  set(key: string, result: ProviderScanResult, ttlMs: number): void {
    // Only cache healthy, executed scans
    if (!result.executed || !result.healthy || ttlMs <= 0) {
      return;
    }

    if (this.cache.size >= this.maxEntries) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) {
        this.cache.delete(oldestKey);
      }
    }

    this.cache.set(key, {
      result,
      expiresAt: Date.now() + ttlMs,
    });
  }

  invalidateWorkspace(_workspaceId?: string): void {
    this.cache.clear();
  }

  getStats(): ScanCacheStats {
    return {
      size: this.cache.size,
      hits: this.hits,
      misses: this.misses,
    };
  }

  clear(): void {
    this.cache.clear();
    this.hits = 0;
    this.misses = 0;
  }
}

export const scanCacheService = new ScanCacheService();
export default scanCacheService;

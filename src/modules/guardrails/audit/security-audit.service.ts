import crypto from 'crypto';
import prisma from '../../../lib/prisma';
import credentialVaultService from '../../../lib/vault/credential-vault.service';
import logger from '../../../lib/logger';
import {
  GuardrailEvaluationResult,
  ScanContext,
  SecurityEventRecord,
} from '../../../types/guardrails.types';

export class SecurityAuditService {
  private readonly maxBufferSize = 500;
  private recentEvents: SecurityEventRecord[] = [];

  hashContent(text: string): string {
    return crypto.createHash('sha256').update(text || '').digest('hex');
  }

  /**
   * Redacts credentials/secrets before logging or storing audit metadata.
   */
  redactMetadata(meta?: Record<string, any>): Record<string, any> | undefined {
    if (!meta) return undefined;
    return credentialVaultService.maskSecrets(meta);
  }

  async recordEvaluation(
    context: ScanContext,
    evaluation: GuardrailEvaluationResult
  ): Promise<SecurityEventRecord | null> {
    // Only record SecurityEvent when a threat signal was detected or action !== ALLOW
    if (evaluation.action === 'ALLOW' && evaluation.risk.signals.length === 0) {
      return null;
    }

    const record: SecurityEventRecord = {
      id: crypto.randomUUID(),
      workspaceId: context.workspaceId,
      userId: context.userId,
      agentId: context.agentId,
      runId: context.runId,
      stage: context.stage,
      action: evaluation.action,
      riskLevel: evaluation.risk.riskLevel,
      riskScore: evaluation.risk.riskScore,
      categories: evaluation.risk.categories,
      trustLevel: evaluation.risk.trustLevel,
      contentHash: evaluation.contentHash,
      reason: evaluation.reason,
      signals: evaluation.risk.signals.map((s) => ({
        ...s,
        matchedSnippet: s.matchedSnippet ? '[REDACTED_MATCH]' : undefined,
      })),
      createdAt: evaluation.evaluatedAt,
    };

    this.recentEvents.unshift(record);
    if (this.recentEvents.length > this.maxBufferSize) {
      this.recentEvents.length = this.maxBufferSize;
    }

    const logMsg = `[GuardrailsAudit] workspace=${record.workspaceId} stage=${record.stage} action=${record.action} risk=${record.riskLevel}(${record.riskScore}) categories=[${record.categories.join(',')}]`;
    if (record.action === 'BLOCK' || record.riskLevel === 'CRITICAL') {
      logger.warn(logMsg);
    } else {
      logger.info(logMsg);
    }

    // Best-effort Prisma persistence (SecurityScan + SecurityEvent)
    try {
      if (prisma.securityScan?.create && prisma.securityEvent?.create) {
        const totalLatency = evaluation.providerResults.reduce(
          (acc, r) => acc + (r.latencyMs || 0),
          0
        );
        const anyCached = evaluation.providerResults.some((r) => Boolean(r.cached));

        const scan = await prisma.securityScan.create({
          data: {
            workspaceId: context.workspaceId,
            userId: context.userId,
            agentId: context.agentId,
            runId: context.runId,
            stage: context.stage,
            trustLevel: evaluation.risk.trustLevel,
            contentHash: evaluation.contentHash,
            riskLevel: evaluation.risk.riskLevel,
            riskScore: evaluation.risk.riskScore,
            action: evaluation.action,
            categories: evaluation.risk.categories,
            providerResults: evaluation.providerResults as any,
            cached: anyCached,
            latencyMs: totalLatency,
          },
        });

        await prisma.securityEvent.create({
          data: {
            workspaceId: record.workspaceId,
            userId: record.userId,
            agentId: record.agentId,
            runId: record.runId,
            scanId: scan.id,
            stage: record.stage,
            action: record.action,
            riskLevel: record.riskLevel,
            riskScore: record.riskScore,
            categories: record.categories,
            trustLevel: record.trustLevel,
            contentHash: record.contentHash,
            reason: record.reason,
            signals: record.signals as any,
          },
        });
      }
    } catch (err: any) {
      logger.debug(`[GuardrailsAudit] Prisma persistence skipped/failed: ${err?.message}`);
    }

    return record;
  }

  async listEvents(workspaceId: string, limit = 50): Promise<SecurityEventRecord[]> {
    try {
      if (prisma.securityEvent?.findMany) {
        const rows = await prisma.securityEvent.findMany({
          where: { workspaceId },
          orderBy: { createdAt: 'desc' },
          take: limit,
        });
        if (rows.length > 0) {
          return rows.map((r: any) => ({
            id: r.id,
            workspaceId: r.workspaceId,
            userId: r.userId || undefined,
            agentId: r.agentId || undefined,
            runId: r.runId || undefined,
            stage: r.stage as any,
            action: r.action as any,
            riskLevel: r.riskLevel as any,
            riskScore: r.riskScore,
            categories: (r.categories || []) as any,
            trustLevel: r.trustLevel as any,
            contentHash: r.contentHash,
            reason: r.reason || undefined,
            signals: (r.signals || []) as any,
            createdAt: r.createdAt,
          }));
        }
      }
    } catch {
      // Fallback to in-memory buffer
    }
    return this.listRecentEvents(workspaceId, limit);
  }

  async getWorkspaceStats(workspaceId: string) {
    try {
      if (prisma.securityScan?.count && prisma.securityEvent?.groupBy) {
        const [totalScans, totalEvents, blockedCount, byRisk] = await Promise.all([
          prisma.securityScan.count({ where: { workspaceId } }),
          prisma.securityEvent.count({ where: { workspaceId } }),
          prisma.securityEvent.count({ where: { workspaceId, action: 'BLOCK' } }),
          prisma.securityEvent.groupBy({
            by: ['riskLevel'],
            where: { workspaceId },
            _count: { riskLevel: true },
          }),
        ]);
        return {
          totalScans,
          totalEvents,
          blockedCount,
          byRiskLevel: Object.fromEntries(
            byRisk.map((r: any) => [r.riskLevel, r._count?.riskLevel || 0])
          ),
        };
      }
    } catch {
      // Fallback to in-memory buffer
    }

    const events = this.listRecentEvents(workspaceId, 500);
    const byRiskLevel: Record<string, number> = {};
    let blockedCount = 0;
    for (const e of events) {
      byRiskLevel[e.riskLevel] = (byRiskLevel[e.riskLevel] || 0) + 1;
      if (e.action === 'BLOCK') blockedCount++;
    }
    return {
      totalScans: events.length,
      totalEvents: events.length,
      blockedCount,
      byRiskLevel,
    };
  }

  listRecentEvents(workspaceId: string, limit = 50): SecurityEventRecord[] {
    return this.recentEvents
      .filter((e) => e.workspaceId === workspaceId)
      .slice(0, limit);
  }

  clearBufferForTesting(): void {
    this.recentEvents = [];
  }
}

export const securityAuditService = new SecurityAuditService();
export default securityAuditService;

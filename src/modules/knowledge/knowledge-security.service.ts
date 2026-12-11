import crypto from 'crypto';
import { KnowledgeTrustLevel } from '@prisma/client';
import prisma from '../../lib/prisma';
import guardrailsOrchestrator from '../guardrails/guardrails.orchestrator';
import { TrustLevel } from '../../types/guardrails.types';

export interface MalwareScanResult {
  clean: boolean;
  threats: string[];
  riskScore: number;
}

export interface IngestionSecurityResult {
  allowed: boolean;
  quarantined: boolean;
  quarantineReason?: string;
  trustLevel: KnowledgeTrustLevel;
  malware: MalwareScanResult;
  riskLevel: string;
  riskScore: number;
  categories: string[];
  scanId?: string;
  scanRecord?: {
    workspaceId: string;
    userId?: string;
    documentId: string;
    documentVersionId: string;
    scanType: string;
    stage: string;
    trustLevel: string;
    contentHash: string;
    riskLevel: string;
    riskScore: number;
    action: string;
    categories: string[];
    providerResults: any;
  };
}

const EICAR_SIGNATURE = 'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*';

export class KnowledgeSecurityService {
  /**
   * Scans raw binary buffers for malware/executable signatures and suspicious active content.
   */
  scanBufferForMalware(buffer?: Buffer, fileName?: string, mimeType?: string): MalwareScanResult {
    if (!buffer || buffer.length === 0) {
      return { clean: true, threats: [], riskScore: 0 };
    }

    const threats: string[] = [];

    // 1. EICAR standard antivirus test string
    const headStr = buffer.subarray(0, Math.min(buffer.length, 65536)).toString('utf-8');
    if (headStr.includes(EICAR_SIGNATURE)) {
      threats.push('EICAR_TEST_SIGNATURE');
    }

    // 2. Executable magic bytes (PE/MZ, ELF, Mach-O)
    if (buffer.length >= 4) {
      const b0 = buffer[0];
      const b1 = buffer[1];
      const b2 = buffer[2];
      const b3 = buffer[3];
      if (b0 === 0x4d && b1 === 0x5a) {
        threats.push('EXECUTABLE_PE_HEADER');
      } else if (b0 === 0x7f && b1 === 0x45 && b2 === 0x4c && b3 === 0x46) {
        threats.push('EXECUTABLE_ELF_HEADER');
      } else if (
        (b0 === 0xfe && b1 === 0xed && b2 === 0xfa && (b3 === 0xce || b3 === 0xcf)) ||
        (b0 === 0xcf && b1 === 0xfa && b2 === 0xed && b3 === 0xfe)
      ) {
        threats.push('EXECUTABLE_MACHO_HEADER');
      }
    }

    // 3. Dangerous extensions
    if (fileName && /\.(exe|dll|bat|cmd|ps1|vbs|scr|msi|sh)$/i.test(fileName)) {
      threats.push('DISALLOWED_EXECUTABLE_EXTENSION');
    }

    // 4. Active PDF JavaScript / Launch actions
    if (
      (mimeType?.includes('pdf') || fileName?.toLowerCase().endsWith('.pdf')) &&
      (/\/JavaScript\b/i.test(headStr) || /\/Launch\b/i.test(headStr))
    ) {
      threats.push('PDF_ACTIVE_SCRIPT_OR_LAUNCH');
    }

    return {
      clean: threats.length === 0,
      threats,
      riskScore: threats.length > 0 ? 1.0 : 0,
    };
  }

  classifyTrustLevel(params: {
    scope: 'PLATFORM' | 'WORKSPACE' | 'USER';
    sourceType: string;
    isVerifiedSource?: boolean;
  }): KnowledgeTrustLevel {
    if (params.scope === 'PLATFORM' && params.isVerifiedSource) {
      return 'PLATFORM_VERIFIED';
    }
    if (params.sourceType === 'CRAWLER_PAGE' || params.sourceType === 'URL' || params.sourceType === 'CRAWLER') {
      return 'EXTERNAL_CRAWLED';
    }
    if (params.scope === 'USER') {
      return 'USER_UPLOADED';
    }
    return 'WORKSPACE_VERIFIED';
  }

  private mapToGuardrailTrust(trustLevel: KnowledgeTrustLevel): TrustLevel {
    switch (trustLevel) {
      case 'PLATFORM_VERIFIED':
      case 'WORKSPACE_VERIFIED':
        return 'WORKSPACE_VERIFIED';
      case 'EXTERNAL_CRAWLED':
        return 'EXTERNAL_CRAWLED';
      default:
        return 'UNTRUSTED';
    }
  }

  /**
   * Inspects an untrusted document during ingestion using malware scanning + Guardrails Runtime.
   */
  async inspectAtIngestion(params: {
    workspaceId: string;
    userId?: string;
    documentId: string;
    documentVersionId: string;
    scope: 'PLATFORM' | 'WORKSPACE' | 'USER';
    sourceType: string;
    extractedText: string;
    buffer?: Buffer;
    fileName?: string;
    mimeType?: string;
    persistScan?: boolean;
  }): Promise<IngestionSecurityResult> {
    const shouldPersist = params.persistScan !== false;
    const trustLevel = this.classifyTrustLevel({
      scope: params.scope,
      sourceType: params.sourceType,
    });

    const malware = this.scanBufferForMalware(params.buffer, params.fileName, params.mimeType);
    if (!malware.clean) {
      const contentHash = crypto
        .createHash('sha256')
        .update(params.buffer || params.extractedText)
        .digest('hex');

      const scanRecord = {
        workspaceId: params.workspaceId,
        userId: params.userId,
        documentId: params.documentId,
        documentVersionId: params.documentVersionId,
        scanType: 'MALWARE',
        stage: 'INGESTION',
        trustLevel,
        contentHash,
        riskLevel: 'CRITICAL',
        riskScore: 1.0,
        action: 'QUARANTINE',
        categories: malware.threats,
        providerResults: { malware } as any,
      };

      const scan = shouldPersist
        ? await prisma.securityScan.create({ data: scanRecord })
        : undefined;

      return {
        allowed: false,
        quarantined: true,
        quarantineReason: `Malware/unsafe file signature detected: ${malware.threats.join(', ')}`,
        trustLevel: 'UNTRUSTED',
        malware,
        riskLevel: 'CRITICAL',
        riskScore: 1.0,
        categories: malware.threats,
        scanId: scan?.id,
        scanRecord,
      };
    }

    // Run Guardrails Runtime on extracted text (sample up to 24KB per scan for latency)
    const sample = params.extractedText.slice(0, 24000);
    const guardRes = await guardrailsOrchestrator.evaluate({
      documents: [sample],
      context: {
        workspaceId: params.workspaceId,
        userId: params.userId,
        stage: 'RETRIEVED_CONTEXT',
        trustLevel: this.mapToGuardrailTrust(trustLevel),
        source: trustLevel === 'EXTERNAL_CRAWLED' ? 'external_crawled' : 'workspace_verified',
      },
    });

    const isQuarantined =
      guardRes.action === 'BLOCK' ||
      guardRes.risk.riskLevel === 'CRITICAL' ||
      guardRes.risk.riskLevel === 'HIGH';

    const scanRecord = {
      workspaceId: params.workspaceId,
      userId: params.userId,
      documentId: params.documentId,
      documentVersionId: params.documentVersionId,
      scanType: 'COMBINED',
      stage: 'INGESTION',
      trustLevel,
      contentHash: guardRes.contentHash,
      riskLevel: guardRes.risk.riskLevel,
      riskScore: guardRes.risk.riskScore,
      action: isQuarantined ? 'QUARANTINE' : guardRes.action,
      categories: guardRes.risk.categories,
      providerResults: guardRes.providerResults as any,
    };

    const scan = shouldPersist
      ? await prisma.securityScan.create({ data: scanRecord })
      : undefined;

    return {
      allowed: !isQuarantined,
      quarantined: isQuarantined,
      quarantineReason: isQuarantined
        ? guardRes.reason || `Prompt injection / unsafe content detected (${guardRes.risk.categories.join(', ')})`
        : undefined,
      trustLevel: isQuarantined ? 'UNTRUSTED' : trustLevel,
      malware,
      riskLevel: guardRes.risk.riskLevel,
      riskScore: guardRes.risk.riskScore,
      categories: guardRes.risk.categories,
      scanId: scan?.id,
      scanRecord,
    };
  }

  /**
   * Retrieval-time validation ensuring retrieved chunks are scanned and marked untrustedData=true.
   */
  async validateRetrievedContent(params: {
    workspaceId: string;
    userId?: string;
    agentId?: string;
    content: string;
    trustLevel?: KnowledgeTrustLevel;
  }): Promise<{
    allowed: boolean;
    sanitizedContent: string;
    flagged: boolean;
    riskLevel: string;
  }> {
    const guardrailTrust = this.mapToGuardrailTrust(params.trustLevel || 'EXTERNAL_CRAWLED');
    const scan = await guardrailsOrchestrator.evaluate({
      documents: [params.content],
      context: {
        workspaceId: params.workspaceId,
        userId: params.userId,
        agentId: params.agentId,
        stage: 'RETRIEVED_CONTEXT',
        trustLevel: guardrailTrust,
        source: guardrailTrust === 'WORKSPACE_VERIFIED' ? 'workspace_verified' : 'external_crawled',
      },
    });

    const flagged = scan.action === 'BLOCK' || scan.action === 'SANITIZE';
    return {
      allowed: scan.action !== 'BLOCK',
      sanitizedContent: flagged
        ? scan.sanitizedText || '[CONTENT_REDACTED_BY_GUARDRAILS: Untrusted instruction detected]'
        : params.content,
      flagged,
      riskLevel: scan.risk.riskLevel,
    };
  }
}

export const knowledgeSecurityService = new KnowledgeSecurityService();
export default knowledgeSecurityService;

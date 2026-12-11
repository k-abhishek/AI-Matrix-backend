import { ProvenanceScanStatus, RiskLevel, TrustLevel } from './guardrails.types';

export interface QdrantPointPayload {
  crawlerId: string;
  pageId: string;
  url: string;
  title: string;
  content: string;
  chunkIndex: number;
  contentHash: string;
  crawledAt: string;
  knowledgeBaseId?: string;
  scope?: 'PLATFORM' | 'WORKSPACE' | 'USER';
  workspaceId?: string | null;
  ownerUserId?: string | null;
  documentId?: string;
  documentVersionId?: string;
  chunkId?: string;
  embeddingModel?: string;
  indexingGeneration?: number;
  pageNumber?: number;
  slideNumber?: number;
  sectionPath?: string;
  heading?: string;
  status?: string;
  trustLevel?: TrustLevel;
  provenanceSource?: string;
  ingestedAt?: string;
  scanStatus?: ProvenanceScanStatus;
  riskLevel?: RiskLevel;
  [key: string]: unknown;
}

export interface CollectionStats {
  pointsCount: number;
  vectorsCount: number;
  status: string;
}

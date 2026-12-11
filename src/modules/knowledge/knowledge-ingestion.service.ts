import crypto from 'crypto';
import {
  DocumentVersion,
  KnowledgeDocument,
  KnowledgeSourceType,
  Prisma,
} from '@prisma/client';
import prisma from '../../lib/prisma';
import { BadRequestError, ForbiddenError } from '../../lib/errors';
import { WorkspaceContext } from '../../middleware/auth';
import objectStorageService from '../../services/object-storage.service';
import chunkingService from '../../services/chunking.service';
import { generatePointId, hashContent } from '../../utils/hashing';
import knowledgeBaseService from './knowledge-base.service';
import documentProcessorRegistry from './processors/processor.registry';
import { ProcessedSegment } from './processors/document-processor.interface';
import knowledgeSecurityService from './knowledge-security.service';
import qdrantCollectionRegistry from './qdrant-collection-registry.service';

export interface IngestDocumentInput {
  knowledgeBaseId: string;
  title: string;
  sourceType?: KnowledgeSourceType;
  sourceId?: string;
  sourceRefId?: string;
  uri?: string;
  fileName?: string;
  mimeType?: string;
  buffer?: Buffer;
  text?: string;
  metadata?: Record<string, any>;
  idempotencyKey?: string;
}

export interface IngestDocumentResult {
  document: KnowledgeDocument;
  version: DocumentVersion;
  deduplicated: boolean;
  quarantined: boolean;
  chunkCount: number;
  outboxId?: string;
}

interface StructuredChunkInput {
  chunkIndex: number;
  content: string;
  contentHash: string;
  tokenCount: number;
  qdrantPointId: string;
  pageNumber?: number;
  slideNumber?: number;
  sectionPath?: string;
  heading?: string;
  timestampStart?: number;
  timestampEnd?: number;
  metadata?: Record<string, any>;
}

const MAX_UPLOAD_BYTES = 50 * 1024 * 1024; // 50 MB

export class KnowledgeIngestionService {
  /**
   * Resumable, idempotent, transactional document ingestion pipeline.
   */
  async ingestDocument(
    ctx: WorkspaceContext,
    input: IngestDocumentInput
  ): Promise<IngestDocumentResult> {
    const kb = await knowledgeBaseService.getKnowledgeBaseById(ctx, input.knowledgeBaseId);
    const perm = await knowledgeBaseService.resolveUserPermission(ctx, kb);
    if (!perm.canWrite) {
      throw new ForbiddenError('Write permission is required to ingest documents into this knowledge base');
    }
    if (kb.status !== 'ACTIVE') {
      throw new BadRequestError(`Cannot ingest into knowledge base with status '${kb.status}'`);
    }

    if (input.buffer && input.buffer.length > MAX_UPLOAD_BYTES) {
      throw new BadRequestError(`File size ${input.buffer.length} exceeds maximum limit of ${MAX_UPLOAD_BYTES} bytes`);
    }

    // 1. Idempotency check (resumable processing)
    if (input.idempotencyKey) {
      const existingVersion = await prisma.documentVersion.findUnique({
        where: { idempotencyKey: input.idempotencyKey },
        include: { document: true },
      });
      if (existingVersion) {
        return {
          document: existingVersion.document,
          version: existingVersion,
          deduplicated: true,
          quarantined: existingVersion.status === 'QUARANTINED',
          chunkCount: existingVersion.chunkCount,
        };
      }
    }

    // 2. Pre-extraction malware check on raw buffer
    if (input.buffer) {
      const malware = knowledgeSecurityService.scanBufferForMalware(
        input.buffer,
        input.fileName,
        input.mimeType
      );
      if (!malware.clean) {
        throw new BadRequestError(
          `Upload rejected: unsafe file or malware signature detected (${malware.threats.join(', ')})`
        );
      }
    }

    // 3. Process & extract canonical text + structural metadata
    const processed = await documentProcessorRegistry.processDocument({
      buffer: input.buffer,
      text: input.text,
      mimeType: input.mimeType,
      fileName: input.fileName,
      sourceUrl: input.uri,
      metadata: input.metadata,
    });

    const extractedText = processed.extractedText.trim();
    if (!extractedText) {
      throw new BadRequestError('Document produced no extractable text');
    }

    const contentHash = hashContent(extractedText);
    const fileHash = input.buffer
      ? crypto.createHash('sha256').update(input.buffer).digest('hex')
      : undefined;

    // 4. Duplicate detection within the KnowledgeBase
    const existingDoc = await prisma.knowledgeDocument.findFirst({
      where: {
        knowledgeBaseId: kb.id,
        deletedAt: null,
        OR: [
          ...(input.uri ? [{ uri: input.uri }] : []),
          { contentHash },
        ],
      },
      include: {
        versions: { orderBy: { versionNumber: 'desc' }, take: 1 },
      },
    });

    if (existingDoc && existingDoc.contentHash === contentHash && existingDoc.versions[0]) {
      return {
        document: existingDoc,
        version: existingDoc.versions[0],
        deduplicated: true,
        quarantined: existingDoc.status === 'QUARANTINED',
        chunkCount: existingDoc.versions[0].chunkCount,
      };
    }

    const documentId = existingDoc?.id || crypto.randomUUID();
    const versionNumber = existingDoc?.versions[0] ? existingDoc.versions[0].versionNumber + 1 : 1;
    const versionId = crypto.randomUUID();

    // 5. Store original file privately in Object Storage (R2/S3 or local fallback)
    const rawBuffer = input.buffer ?? Buffer.from(input.text || extractedText, 'utf-8');
    const rawMime = input.mimeType || 'text/plain';
    const rawFileName = input.fileName || `${input.title.slice(0, 60)}.txt`;
    const objectKey = objectStorageService.buildObjectKey(
      kb.workspaceId,
      kb.id,
      documentId,
      versionNumber,
      rawFileName
    );
    const storedObj = await objectStorageService.putObject(objectKey, rawBuffer, rawMime);

    // 6. Security inspection (Malware + Guardrails Prompt Injection + Trust Classification)
    const security = await knowledgeSecurityService.inspectAtIngestion({
      workspaceId: kb.workspaceId || 'platform',
      userId: ctx.userId,
      documentId,
      documentVersionId: versionId,
      scope: kb.scope,
      sourceType: input.sourceType || (input.buffer ? 'FILE' : 'TEXT'),
      extractedText,
      buffer: input.buffer,
      fileName: input.fileName,
      mimeType: input.mimeType,
      persistScan: false,
    });

    // 7. Build structure-preserving canonical chunks
    const structuredChunks = this.buildStructuredChunks(
      processed.segments,
      versionId,
      kb.id,
      input.uri || `kb://${kb.id}/${documentId}`,
      input.title
    );

    const collectionSpec = qdrantCollectionRegistry.resolveForKnowledgeBase(kb);
    const idempotencyKey =
      input.idempotencyKey || `ingest:${kb.id}:${documentId}:v${versionNumber}:${contentHash.slice(0, 16)}`;

    // 8. Transactional persistence in PostgreSQL (Document + Version + Chunks + EmbeddingJob + IndexOutbox)
    const txResult = await prisma.$transaction(async (tx) => {
      const doc = existingDoc
        ? await tx.knowledgeDocument.update({
            where: { id: existingDoc.id },
            data: {
              title: input.title.trim(),
              contentHash,
              fileName: input.fileName ?? existingDoc.fileName,
              mimeType: rawMime,
              fileSizeBytes: storedObj.sizeBytes,
              chunkCount: structuredChunks.length,
              status: security.quarantined ? 'QUARANTINED' : 'INDEXING',
              trustLevel: security.trustLevel,
              quarantinedReason: security.quarantineReason ?? null,
              metadata: {
                ...(input.metadata || {}),
                ...processed.metadata,
              } as Prisma.InputJsonValue,
            },
          })
        : await tx.knowledgeDocument.create({
            data: {
              id: documentId,
              knowledgeBaseId: kb.id,
              sourceId: input.sourceId ?? null,
              workspaceId: kb.workspaceId,
              ownerUserId: ctx.userId,
              sourceType: input.sourceType || (input.buffer ? 'FILE' : 'TEXT'),
              sourceRefId: input.sourceRefId ?? null,
              title: input.title.trim(),
              uri: input.uri || `kb://${kb.id}/${documentId}`,
              fileName: rawFileName,
              mimeType: rawMime,
              fileSizeBytes: storedObj.sizeBytes,
              contentHash,
              chunkCount: structuredChunks.length,
              status: security.quarantined ? 'QUARANTINED' : 'INDEXING',
              trustLevel: security.trustLevel,
              provenance: {
                uploadedBy: ctx.userId,
                originalSourceRef: input.uri || rawFileName,
                scanId: security.scanId,
              } as Prisma.InputJsonValue,
              quarantinedReason: security.quarantineReason ?? null,
              metadata: {
                ...(input.metadata || {}),
                ...processed.metadata,
              } as Prisma.InputJsonValue,
            },
          });

      const version = await tx.documentVersion.create({
        data: {
          id: versionId,
          documentId: doc.id,
          knowledgeBaseId: kb.id,
          workspaceId: kb.workspaceId,
          versionNumber,
          status: security.quarantined ? 'QUARANTINED' : 'INDEXING',
          contentHash,
          fileHash: fileHash ?? storedObj.sha256,
          objectBucket: storedObj.bucket,
          objectKey: storedObj.key,
          mimeType: storedObj.mimeType,
          fileSizeBytes: storedObj.sizeBytes,
          extractedText,
          extractedMetadata: processed.metadata as Prisma.InputJsonValue,
          chunkCount: structuredChunks.length,
          embeddingModel: collectionSpec.embeddingModel,
          vectorDimension: collectionSpec.vectorDimension,
          indexingGeneration: kb.indexingGeneration,
          idempotencyKey,
          createdByUserId: ctx.userId,
          errorMessage: security.quarantineReason ?? null,
        },
      });

      if (security.scanRecord) {
        await tx.securityScan.create({
          data: security.scanRecord,
        });
      }

      if (structuredChunks.length > 0) {
        await tx.documentChunk.createMany({
          data: structuredChunks.map((c) => ({
            documentVersionId: version.id,
            documentId: doc.id,
            knowledgeBaseId: kb.id,
            workspaceId: kb.workspaceId,
            chunkIndex: c.chunkIndex,
            content: c.content,
            contentHash: c.contentHash,
            tokenCount: c.tokenCount,
            qdrantPointId: c.qdrantPointId,
            pageNumber: c.pageNumber ?? null,
            slideNumber: c.slideNumber ?? null,
            sectionPath: c.sectionPath ?? null,
            heading: c.heading ?? null,
            timestampStart: c.timestampStart ?? null,
            timestampEnd: c.timestampEnd ?? null,
            metadata: (c.metadata ?? {}) as Prisma.InputJsonValue,
            embeddingModel: collectionSpec.embeddingModel,
            indexingGeneration: kb.indexingGeneration,
          })),
        });
      }

      let outboxId: string | undefined;
      if (!security.quarantined) {
        await tx.embeddingJob.create({
          data: {
            knowledgeBaseId: kb.id,
            documentId: doc.id,
            documentVersionId: version.id,
            workspaceId: kb.workspaceId,
            embeddingModel: collectionSpec.embeddingModel,
            vectorDimension: collectionSpec.vectorDimension,
            indexingGeneration: kb.indexingGeneration,
            status: 'PENDING',
            totalChunks: structuredChunks.length,
            idempotencyKey: `embed:${version.id}:gen${kb.indexingGeneration}`,
          },
        });

        const outbox = await tx.indexOutbox.create({
          data: {
            knowledgeBaseId: kb.id,
            documentId: doc.id,
            documentVersionId: version.id,
            workspaceId: kb.workspaceId,
            operation: 'UPSERT_VERSION',
            collectionName: collectionSpec.collectionName,
            payload: {
              documentId: doc.id,
              documentVersionId: version.id,
              indexingGeneration: kb.indexingGeneration,
            },
            status: 'PENDING',
            idempotencyKey: `outbox:upsert:${version.id}:gen${kb.indexingGeneration}`,
          },
        });
        outboxId = outbox.id;
      }

      return { doc, version, outboxId };
    });

    return {
      document: txResult.doc,
      version: txResult.version,
      deduplicated: false,
      quarantined: security.quarantined,
      chunkCount: structuredChunks.length,
      outboxId: txResult.outboxId,
    };
  }

  /**
   * Integrates the existing Cheerio crawler as a KnowledgeSource without duplicating crawl logic.
   */
  async ensureCrawlerSource(params: {
    crawlerId: string;
    knowledgeBaseId: string;
    workspaceId: string | null;
    ownerUserId: string;
    name: string;
    uri: string;
  }) {
    return prisma.knowledgeSource.upsert({
      where: { crawlerId: params.crawlerId },
      create: {
        knowledgeBaseId: params.knowledgeBaseId,
        workspaceId: params.workspaceId,
        ownerUserId: params.ownerUserId,
        sourceType: 'CRAWLER',
        name: params.name,
        uri: params.uri,
        crawlerId: params.crawlerId,
        status: 'ACTIVE',
      },
      update: {
        knowledgeBaseId: params.knowledgeBaseId,
        name: params.name,
        uri: params.uri,
        lastSyncedAt: new Date(),
      },
    });
  }

  private buildStructuredChunks(
    segments: ProcessedSegment[],
    versionId: string,
    kbId: string,
    uri: string,
    title: string
  ): StructuredChunkInput[] {
    const result: StructuredChunkInput[] = [];
    let chunkIndex = 0;

    for (const seg of segments) {
      const subChunks = chunkingService.chunkText(seg.text, {
        crawlerId: `kb_${kbId}`,
        pageId: versionId,
        url: uri,
        title,
      });

      for (const sc of subChunks) {
        result.push({
          chunkIndex,
          content: sc.content,
          contentHash: sc.contentHash,
          tokenCount: sc.tokenCount,
          qdrantPointId: generatePointId(versionId, chunkIndex),
          pageNumber: seg.pageNumber,
          slideNumber: seg.slideNumber,
          sectionPath: seg.sectionPath,
          heading: seg.heading,
          timestampStart: seg.timestampStart,
          timestampEnd: seg.timestampEnd,
          metadata: seg.metadata,
        });
        chunkIndex++;
      }
    }

    return result;
  }
}

export const knowledgeIngestionService = new KnowledgeIngestionService();
export default knowledgeIngestionService;

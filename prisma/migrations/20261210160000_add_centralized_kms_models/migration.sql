-- AlterEnum
ALTER TYPE "KnowledgeScope" ADD VALUE IF NOT EXISTS 'USER';

-- AlterEnum
ALTER TYPE "KnowledgeBaseStatus" ADD VALUE IF NOT EXISTS 'DELETED';

-- AlterEnum
ALTER TYPE "KnowledgeSourceType" ADD VALUE IF NOT EXISTS 'CRAWLER';
ALTER TYPE "KnowledgeSourceType" ADD VALUE IF NOT EXISTS 'URL';
ALTER TYPE "KnowledgeSourceType" ADD VALUE IF NOT EXISTS 'API';

-- AlterEnum
ALTER TYPE "KnowledgeDocumentStatus" ADD VALUE IF NOT EXISTS 'PENDING';
ALTER TYPE "KnowledgeDocumentStatus" ADD VALUE IF NOT EXISTS 'PROCESSING';
ALTER TYPE "KnowledgeDocumentStatus" ADD VALUE IF NOT EXISTS 'READY';
ALTER TYPE "KnowledgeDocumentStatus" ADD VALUE IF NOT EXISTS 'ARCHIVED';
ALTER TYPE "KnowledgeDocumentStatus" ADD VALUE IF NOT EXISTS 'DELETED';

-- CreateEnum
CREATE TYPE "KnowledgeSourceStatus" AS ENUM ('ACTIVE', 'PAUSED', 'DISABLED', 'ERROR');

-- CreateEnum
CREATE TYPE "KnowledgeMemberRole" AS ENUM ('OWNER', 'ADMIN', 'EDITOR', 'VIEWER');

-- CreateEnum
CREATE TYPE "DocumentVersionStatus" AS ENUM ('PENDING', 'PROCESSING', 'INDEXING', 'READY', 'FAILED', 'QUARANTINED', 'SUPERSEDED', 'DELETED');

-- CreateEnum
CREATE TYPE "DocumentAccessLevel" AS ENUM ('READ', 'WRITE', 'ADMIN', 'DENY');

-- CreateEnum
CREATE TYPE "KnowledgeTrustLevel" AS ENUM ('PLATFORM_VERIFIED', 'WORKSPACE_VERIFIED', 'USER_UPLOADED', 'EXTERNAL_CRAWLED', 'UNTRUSTED');

-- CreateEnum
CREATE TYPE "OutboxOperation" AS ENUM ('UPSERT_VERSION', 'DELETE_VERSION', 'DELETE_DOCUMENT', 'DELETE_KB', 'REBUILD_COLLECTION');

-- CreateEnum
CREATE TYPE "OutboxStatus" AS ENUM ('PENDING', 'PROCESSING', 'COMPLETED', 'FAILED', 'DEAD_LETTER');

-- CreateEnum
CREATE TYPE "EmbeddingJobStatus" AS ENUM ('PENDING', 'PROCESSING', 'COMPLETED', 'FAILED', 'CANCELLED');

-- AlterTable knowledge_bases
ALTER TABLE "knowledge_bases"
  ADD COLUMN IF NOT EXISTS "embeddingModel" TEXT NOT NULL DEFAULT 'gemini-embedding-001',
  ADD COLUMN IF NOT EXISTS "vectorDimension" INTEGER NOT NULL DEFAULT 768,
  ADD COLUMN IF NOT EXISTS "vectorDistance" TEXT NOT NULL DEFAULT 'Cosine',
  ADD COLUMN IF NOT EXISTS "indexingGeneration" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "archivedAt" TIMESTAMP(3);

CREATE INDEX IF NOT EXISTS "knowledge_bases_ownerUserId_scope_idx" ON "knowledge_bases"("ownerUserId", "scope");

-- CreateTable knowledge_sources
CREATE TABLE "knowledge_sources" (
    "id" TEXT NOT NULL,
    "knowledgeBaseId" TEXT NOT NULL,
    "workspaceId" TEXT,
    "ownerUserId" TEXT NOT NULL,
    "sourceType" "KnowledgeSourceType" NOT NULL,
    "name" TEXT NOT NULL,
    "uri" TEXT,
    "crawlerId" TEXT,
    "config" JSONB,
    "status" "KnowledgeSourceStatus" NOT NULL DEFAULT 'ACTIVE',
    "lastSyncedAt" TIMESTAMP(3),
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "knowledge_sources_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "knowledge_sources_crawlerId_key" ON "knowledge_sources"("crawlerId");
CREATE INDEX "knowledge_sources_knowledgeBaseId_status_idx" ON "knowledge_sources"("knowledgeBaseId", "status");
CREATE INDEX "knowledge_sources_workspaceId_idx" ON "knowledge_sources"("workspaceId");

ALTER TABLE "knowledge_sources" ADD CONSTRAINT "knowledge_sources_knowledgeBaseId_fkey" FOREIGN KEY ("knowledgeBaseId") REFERENCES "knowledge_bases"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "knowledge_sources" ADD CONSTRAINT "knowledge_sources_crawlerId_fkey" FOREIGN KEY ("crawlerId") REFERENCES "crawlers"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- CreateTable knowledge_base_members
CREATE TABLE "knowledge_base_members" (
    "id" TEXT NOT NULL,
    "knowledgeBaseId" TEXT NOT NULL,
    "workspaceId" TEXT,
    "userId" TEXT NOT NULL,
    "role" "KnowledgeMemberRole" NOT NULL DEFAULT 'VIEWER',
    "grantedByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "knowledge_base_members_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "knowledge_base_members_knowledgeBaseId_userId_key" ON "knowledge_base_members"("knowledgeBaseId", "userId");
CREATE INDEX "knowledge_base_members_userId_workspaceId_idx" ON "knowledge_base_members"("userId", "workspaceId");
CREATE INDEX "knowledge_base_members_knowledgeBaseId_role_idx" ON "knowledge_base_members"("knowledgeBaseId", "role");

ALTER TABLE "knowledge_base_members" ADD CONSTRAINT "knowledge_base_members_knowledgeBaseId_fkey" FOREIGN KEY ("knowledgeBaseId") REFERENCES "knowledge_bases"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AlterTable knowledge_documents
ALTER TABLE "knowledge_documents"
  ADD COLUMN IF NOT EXISTS "sourceId" TEXT,
  ADD COLUMN IF NOT EXISTS "ownerUserId" TEXT,
  ADD COLUMN IF NOT EXISTS "fileName" TEXT,
  ADD COLUMN IF NOT EXISTS "mimeType" TEXT,
  ADD COLUMN IF NOT EXISTS "fileSizeBytes" INTEGER,
  ADD COLUMN IF NOT EXISTS "activeVersionId" TEXT,
  ADD COLUMN IF NOT EXISTS "trustLevel" "KnowledgeTrustLevel" NOT NULL DEFAULT 'WORKSPACE_VERIFIED',
  ADD COLUMN IF NOT EXISTS "provenance" JSONB,
  ADD COLUMN IF NOT EXISTS "quarantinedReason" TEXT,
  ADD COLUMN IF NOT EXISTS "deletedAt" TIMESTAMP(3);

CREATE INDEX IF NOT EXISTS "knowledge_documents_workspaceId_status_idx" ON "knowledge_documents"("workspaceId", "status");
CREATE INDEX IF NOT EXISTS "knowledge_documents_sourceId_idx" ON "knowledge_documents"("sourceId");
CREATE INDEX IF NOT EXISTS "knowledge_documents_contentHash_idx" ON "knowledge_documents"("contentHash");

ALTER TABLE "knowledge_documents" ADD CONSTRAINT "knowledge_documents_sourceId_fkey" FOREIGN KEY ("sourceId") REFERENCES "knowledge_sources"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- CreateTable document_versions
CREATE TABLE "document_versions" (
    "id" TEXT NOT NULL,
    "documentId" TEXT NOT NULL,
    "knowledgeBaseId" TEXT NOT NULL,
    "workspaceId" TEXT,
    "versionNumber" INTEGER NOT NULL,
    "status" "DocumentVersionStatus" NOT NULL DEFAULT 'PENDING',
    "contentHash" TEXT NOT NULL,
    "fileHash" TEXT,
    "objectBucket" TEXT,
    "objectKey" TEXT,
    "mimeType" TEXT,
    "fileSizeBytes" INTEGER,
    "extractedText" TEXT NOT NULL,
    "extractedMetadata" JSONB,
    "chunkCount" INTEGER NOT NULL DEFAULT 0,
    "embeddingModel" TEXT NOT NULL DEFAULT 'gemini-embedding-001',
    "vectorDimension" INTEGER NOT NULL DEFAULT 768,
    "indexingGeneration" INTEGER NOT NULL DEFAULT 1,
    "idempotencyKey" TEXT,
    "errorMessage" TEXT,
    "createdByUserId" TEXT,
    "readyAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "document_versions_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "document_versions_idempotencyKey_key" ON "document_versions"("idempotencyKey");
CREATE UNIQUE INDEX "document_versions_documentId_versionNumber_key" ON "document_versions"("documentId", "versionNumber");
CREATE INDEX "document_versions_knowledgeBaseId_status_idx" ON "document_versions"("knowledgeBaseId", "status");
CREATE INDEX "document_versions_workspaceId_status_idx" ON "document_versions"("workspaceId", "status");
CREATE INDEX "document_versions_contentHash_idx" ON "document_versions"("contentHash");

ALTER TABLE "document_versions" ADD CONSTRAINT "document_versions_documentId_fkey" FOREIGN KEY ("documentId") REFERENCES "knowledge_documents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- CreateTable document_chunks
CREATE TABLE "document_chunks" (
    "id" TEXT NOT NULL,
    "documentVersionId" TEXT NOT NULL,
    "documentId" TEXT NOT NULL,
    "knowledgeBaseId" TEXT NOT NULL,
    "workspaceId" TEXT,
    "chunkIndex" INTEGER NOT NULL,
    "content" TEXT NOT NULL,
    "contentHash" TEXT NOT NULL,
    "tokenCount" INTEGER NOT NULL DEFAULT 0,
    "qdrantPointId" TEXT NOT NULL,
    "pageNumber" INTEGER,
    "slideNumber" INTEGER,
    "sectionPath" TEXT,
    "heading" TEXT,
    "timestampStart" DOUBLE PRECISION,
    "timestampEnd" DOUBLE PRECISION,
    "metadata" JSONB,
    "embeddingModel" TEXT NOT NULL DEFAULT 'gemini-embedding-001',
    "indexingGeneration" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "document_chunks_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "document_chunks_qdrantPointId_key" ON "document_chunks"("qdrantPointId");
CREATE UNIQUE INDEX "document_chunks_documentVersionId_chunkIndex_key" ON "document_chunks"("documentVersionId", "chunkIndex");
CREATE INDEX "document_chunks_documentId_idx" ON "document_chunks"("documentId");
CREATE INDEX "document_chunks_knowledgeBaseId_workspaceId_idx" ON "document_chunks"("knowledgeBaseId", "workspaceId");
CREATE INDEX "document_chunks_qdrantPointId_idx" ON "document_chunks"("qdrantPointId");
CREATE INDEX "document_chunks_content_fts_idx" ON "document_chunks" USING GIN (to_tsvector('english', "content"));

ALTER TABLE "document_chunks" ADD CONSTRAINT "document_chunks_documentVersionId_fkey" FOREIGN KEY ("documentVersionId") REFERENCES "document_versions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- CreateTable document_access
CREATE TABLE "document_access" (
    "id" TEXT NOT NULL,
    "documentId" TEXT NOT NULL,
    "knowledgeBaseId" TEXT NOT NULL,
    "workspaceId" TEXT,
    "subjectType" TEXT NOT NULL,
    "subjectId" TEXT NOT NULL,
    "accessLevel" "DocumentAccessLevel" NOT NULL DEFAULT 'READ',
    "grantedByUserId" TEXT,
    "expiresAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "document_access_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "document_access_documentId_subjectType_subjectId_key" ON "document_access"("documentId", "subjectType", "subjectId");
CREATE INDEX "document_access_knowledgeBaseId_subjectType_subjectId_idx" ON "document_access"("knowledgeBaseId", "subjectType", "subjectId");

ALTER TABLE "document_access" ADD CONSTRAINT "document_access_documentId_fkey" FOREIGN KEY ("documentId") REFERENCES "knowledge_documents"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "document_access" ADD CONSTRAINT "document_access_knowledgeBaseId_fkey" FOREIGN KEY ("knowledgeBaseId") REFERENCES "knowledge_bases"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- CreateTable embedding_jobs
CREATE TABLE "embedding_jobs" (
    "id" TEXT NOT NULL,
    "knowledgeBaseId" TEXT NOT NULL,
    "documentId" TEXT NOT NULL,
    "documentVersionId" TEXT NOT NULL,
    "workspaceId" TEXT,
    "embeddingModel" TEXT NOT NULL,
    "vectorDimension" INTEGER NOT NULL DEFAULT 768,
    "indexingGeneration" INTEGER NOT NULL DEFAULT 1,
    "status" "EmbeddingJobStatus" NOT NULL DEFAULT 'PENDING',
    "totalChunks" INTEGER NOT NULL DEFAULT 0,
    "processedChunks" INTEGER NOT NULL DEFAULT 0,
    "attemptCount" INTEGER NOT NULL DEFAULT 0,
    "maxAttempts" INTEGER NOT NULL DEFAULT 5,
    "idempotencyKey" TEXT NOT NULL,
    "lockedBy" TEXT,
    "lockedAt" TIMESTAMP(3),
    "nextRetryAt" TIMESTAMP(3),
    "lastError" TEXT,
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "embedding_jobs_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "embedding_jobs_idempotencyKey_key" ON "embedding_jobs"("idempotencyKey");
CREATE INDEX "embedding_jobs_status_nextRetryAt_idx" ON "embedding_jobs"("status", "nextRetryAt");
CREATE INDEX "embedding_jobs_documentVersionId_idx" ON "embedding_jobs"("documentVersionId");
CREATE INDEX "embedding_jobs_knowledgeBaseId_status_idx" ON "embedding_jobs"("knowledgeBaseId", "status");

ALTER TABLE "embedding_jobs" ADD CONSTRAINT "embedding_jobs_knowledgeBaseId_fkey" FOREIGN KEY ("knowledgeBaseId") REFERENCES "knowledge_bases"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "embedding_jobs" ADD CONSTRAINT "embedding_jobs_documentVersionId_fkey" FOREIGN KEY ("documentVersionId") REFERENCES "document_versions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- CreateTable index_outbox
CREATE TABLE "index_outbox" (
    "id" TEXT NOT NULL,
    "knowledgeBaseId" TEXT NOT NULL,
    "documentId" TEXT,
    "documentVersionId" TEXT,
    "workspaceId" TEXT,
    "operation" "OutboxOperation" NOT NULL,
    "collectionName" TEXT NOT NULL,
    "payload" JSONB,
    "status" "OutboxStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "maxAttempts" INTEGER NOT NULL DEFAULT 5,
    "idempotencyKey" TEXT NOT NULL,
    "lockedBy" TEXT,
    "lockedAt" TIMESTAMP(3),
    "nextRunAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastError" TEXT,
    "processedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "index_outbox_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "index_outbox_idempotencyKey_key" ON "index_outbox"("idempotencyKey");
CREATE INDEX "index_outbox_status_nextRunAt_idx" ON "index_outbox"("status", "nextRunAt");
CREATE INDEX "index_outbox_lockedAt_idx" ON "index_outbox"("lockedAt");
CREATE INDEX "index_outbox_knowledgeBaseId_status_idx" ON "index_outbox"("knowledgeBaseId", "status");
CREATE INDEX "index_outbox_documentVersionId_idx" ON "index_outbox"("documentVersionId");

ALTER TABLE "index_outbox" ADD CONSTRAINT "index_outbox_knowledgeBaseId_fkey" FOREIGN KEY ("knowledgeBaseId") REFERENCES "knowledge_bases"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "index_outbox" ADD CONSTRAINT "index_outbox_documentVersionId_fkey" FOREIGN KEY ("documentVersionId") REFERENCES "document_versions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AlterTable agent_knowledge_bases
ALTER TABLE "agent_knowledge_bases"
  ADD COLUMN IF NOT EXISTS "canRead" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS "canWrite" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "priority" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "grantedByUserId" TEXT;

-- AlterTable security_scans
ALTER TABLE "security_scans"
  ADD COLUMN IF NOT EXISTS "documentId" TEXT,
  ADD COLUMN IF NOT EXISTS "documentVersionId" TEXT,
  ADD COLUMN IF NOT EXISTS "scanType" TEXT NOT NULL DEFAULT 'GUARDRAILS';

CREATE INDEX IF NOT EXISTS "security_scans_documentId_idx" ON "security_scans"("documentId");
CREATE INDEX IF NOT EXISTS "security_scans_documentVersionId_idx" ON "security_scans"("documentVersionId");

ALTER TABLE "security_scans" ADD CONSTRAINT "security_scans_documentId_fkey" FOREIGN KEY ("documentId") REFERENCES "knowledge_documents"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "security_scans" ADD CONSTRAINT "security_scans_documentVersionId_fkey" FOREIGN KEY ("documentVersionId") REFERENCES "document_versions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

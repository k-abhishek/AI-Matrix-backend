/*
  Warnings:

  - A unique constraint covering the columns `[sourceKey]` on the table `legal_sources` will be added. If there are existing duplicate values, this will fail.
  - A unique constraint covering the columns `[baseUrl]` on the table `legal_sources` will be added. If there are existing duplicate values, this will fail.

*/
-- DropIndex
DROP INDEX "knowledge_documents_workspaceId_idx";

-- AlterTable
ALTER TABLE "agent_approvals" ADD COLUMN     "actionSummary" TEXT,
ADD COLUMN     "connectorKey" TEXT,
ADD COLUMN     "encryptedParameters" TEXT,
ADD COLUMN     "parametersAuthTag" TEXT,
ADD COLUMN     "parametersIv" TEXT,
ADD COLUMN     "payloadHash" TEXT,
ALTER COLUMN "agentVersionId" DROP NOT NULL;

-- AlterTable
ALTER TABLE "connector_definitions" ADD COLUMN     "transientDataOnly" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "connector_tools" ADD COLUMN     "riskTier" TEXT NOT NULL DEFAULT 'READ';

-- AlterTable
ALTER TABLE "legal_sources" ADD COLUMN     "crawlConfig" JSONB,
ADD COLUMN     "discoveredCount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "downloadedCount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "enabled" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "extractedCount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "failedCount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "indexedCount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "ingestionMethod" TEXT NOT NULL DEFAULT 'WEB_CRAWL',
ADD COLUMN     "ingestionStatus" TEXT NOT NULL DEFAULT 'PENDING',
ADD COLUMN     "jurisdiction" TEXT NOT NULL DEFAULT 'INDIA',
ADD COLUMN     "jurisdictionLevel" TEXT NOT NULL DEFAULT 'CENTRAL',
ADD COLUMN     "lastError" TEXT,
ADD COLUMN     "lastIngestionAt" TIMESTAMP(3),
ADD COLUMN     "lastRunId" TEXT,
ADD COLUMN     "lastSuccessAt" TIMESTAMP(3),
ADD COLUMN     "metadata" JSONB,
ADD COLUMN     "persistedCount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "sourceKey" TEXT,
ADD COLUMN     "sourceType" TEXT NOT NULL DEFAULT 'LEGISLATION';

-- CreateTable
CREATE TABLE "legal_ingestion_runs" (
    "id" TEXT NOT NULL,
    "runType" TEXT NOT NULL DEFAULT 'INITIAL_LEGAL_IMPORT',
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),
    "discoveredCount" INTEGER NOT NULL DEFAULT 0,
    "downloadedCount" INTEGER NOT NULL DEFAULT 0,
    "extractedCount" INTEGER NOT NULL DEFAULT 0,
    "persistedCount" INTEGER NOT NULL DEFAULT 0,
    "indexedCount" INTEGER NOT NULL DEFAULT 0,
    "failedCount" INTEGER NOT NULL DEFAULT 0,
    "duplicateCount" INTEGER NOT NULL DEFAULT 0,
    "pendingReviewCount" INTEGER NOT NULL DEFAULT 0,
    "lastProcessedDocumentId" TEXT,
    "errorSummary" TEXT,
    "reportJson" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "legal_ingestion_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "discovered_legal_documents" (
    "id" TEXT NOT NULL,
    "knowledgeSourceId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "originalUrl" TEXT NOT NULL,
    "canonicalUrl" TEXT NOT NULL,
    "fileType" TEXT NOT NULL,
    "mimeType" TEXT,
    "fileSize" INTEGER,
    "sha256" TEXT,
    "storageReference" TEXT,
    "legalDocumentId" TEXT,
    "discoveredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "downloadedAt" TIMESTAMP(3),
    "downloadStatus" TEXT NOT NULL DEFAULT 'PENDING',
    "processingStatus" TEXT NOT NULL DEFAULT 'PENDING',
    "lastError" TEXT,
    "metadata" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "discovered_legal_documents_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "legal_ingestion_runs_runType_status_idx" ON "legal_ingestion_runs"("runType", "status");

-- CreateIndex
CREATE UNIQUE INDEX "discovered_legal_documents_canonicalUrl_key" ON "discovered_legal_documents"("canonicalUrl");

-- CreateIndex
CREATE INDEX "discovered_legal_documents_knowledgeSourceId_downloadStatus_idx" ON "discovered_legal_documents"("knowledgeSourceId", "downloadStatus", "processingStatus");

-- CreateIndex
CREATE INDEX "discovered_legal_documents_sha256_idx" ON "discovered_legal_documents"("sha256");

-- CreateIndex
CREATE INDEX "agent_approvals_expiresAt_idx" ON "agent_approvals"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "legal_sources_sourceKey_key" ON "legal_sources"("sourceKey");

-- CreateIndex
CREATE UNIQUE INDEX "legal_sources_baseUrl_key" ON "legal_sources"("baseUrl");

-- CreateIndex
CREATE INDEX "legal_sources_enabled_ingestionStatus_idx" ON "legal_sources"("enabled", "ingestionStatus");

-- AddForeignKey
ALTER TABLE "discovered_legal_documents" ADD CONSTRAINT "discovered_legal_documents_knowledgeSourceId_fkey" FOREIGN KEY ("knowledgeSourceId") REFERENCES "legal_sources"("id") ON DELETE CASCADE ON UPDATE CASCADE;

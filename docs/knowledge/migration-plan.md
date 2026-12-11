# Knowledge Management System (KMS) Migration Plan

> **Status**: Phase 1 Audit Deliverable  
> **Principle**: Incremental, backward-compatible migration with zero unverified data loss and strict fail-closed tenant isolation.

---

## 1. Legacy Inventory & Mapping

### 1.1 Existing Entities to Target KMS Models

| Legacy Model / Store | Target KMS Model(s) | Migration Strategy |
| :--- | :--- | :--- |
| `Crawler` | `KnowledgeSource` (type `CRAWLER`) + linked `KnowledgeBase` | Preserve `Crawler` table and routes; create/link a `KnowledgeSource` record for each `Crawler` and bind to a `KnowledgeBase`. |
| `CrawledPage` | `KnowledgeDocument` + `DocumentVersion` | Map each `CrawledPage` to a `KnowledgeDocument` (`sourceType: CRAWLER_PAGE`) and an immutable `DocumentVersion` (`versionNumber: 1`) containing canonical extracted text. |
| `CrawledChunk` | `DocumentChunk` | Backfill `DocumentChunk` rows preserving `chunkIndex`, `contentHash`, `tokenCount`, and existing `qdrantPointId` where possible. |
| `KnowledgeBase` (v1) | `KnowledgeBase` (v2) | Extend in-place with `embeddingModel`, `vectorDimension`, `collectionRegistryId`, `USER` scope support, and `KnowledgeBaseMember`. |
| `KnowledgeDocument` (v1) | `KnowledgeDocument` + `DocumentVersion` + `DocumentChunk` | Backfill `DocumentVersion` (`v1`) and `DocumentChunk` rows from existing Qdrant payloads where PG text is missing. |
| `AgentKnowledgeBase` | `KnowledgeBaseAgent` (or extended `AgentKnowledgeBase`) | Preserve existing `agent_knowledge_bases` table and add `retrievalMode`, `permissions`, and `isEnabled` without breaking `AgentRuntimeService`. |
| `LegalRawDocument` (Mongo) | Private R2/S3 `ObjectStorage` + `DocumentVersion` | Migrate raw binaries/text references from Mongo `rawBinaryBase64` to private object storage keys; keep `LegalDocument` / `LegalProvisionVersion` in PG as canonical legal store. |

---

## 2. Handling Legacy Records Without `workspaceId`

1. **Audit & Classify**: Inspect all `Crawler` rows where `workspaceId IS NULL` or `knowledgeBaseId IS NULL`, and all Qdrant points in `website_content` or per-crawler collections lacking `workspaceId`.
2. **Explicit Classification Rules**:
   - **Verified Public Content**: Crawlers/documents explicitly approved by a platform administrator as public reference data are migrated to an explicitly configured `PLATFORM` Knowledge Base (`Legacy Platform Knowledge Base`).
   - **Known Workspace Content**: Crawlers/documents whose ownership can be traced to a Clerk `orgId` or `userId` are migrated to a `WORKSPACE` or `USER` Knowledge Base for that tenant.
   - **Unknown / Private Ownership**: Any record with missing or ambiguous ownership is **quarantined** (`status = QUARANTINED`, `trustLevel = UNTRUSTED`) and excluded from all retrieval queries.
   - **Fail-Closed Guarantee**: Missing `workspaceId` is **never** treated as `PLATFORM` or public access.

---

## 3. Qdrant Collection & Point Migration

1. **Preserve Point IDs**: Existing deterministic UUIDs (`generatePointId(pageId, chunkIndex)`) are preserved in `DocumentChunk.qdrantPointId` so references remain stable.
2. **In-Place Payload Backfill vs. Rebuild**:
   - When the existing collection uses the same embedding model (`gemini-embedding-001`, 768 dims, Cosine), points can be copied/re-indexed into the shared collection (`kms_gemini_embedding_001_768_cosine`) with updated payloads (`knowledgeBaseId`, `documentId`, `documentVersionId`, `chunkId`, `scope`, `workspaceId`, `ownerUserId`, `status`, `embeddingGeneration`).
   - Vectors are regenerated via `IndexOutbox` only when the embedding model/dimension differs or when point text/vectors are missing/corrupted.
3. **Collection Decommissioning**: Legacy per-crawler and per-KB collections are kept read-only during dual-read validation and deleted only after 100% reconciliation passes.

---

## 4. Dual-Read Validation & Cutover

1. **Phase A (Dual-Write)**: New ingestions and crawls write to both the new KMS tables (`DocumentVersion`, `DocumentChunk`, `IndexOutbox`) and maintain backward-compatible `CrawledPage`/`CrawledChunk` links.
2. **Phase B (Dual-Read Verification)**:
   - Run `KnowledgeMigrationService.validateDualRead(kbId, sampleQueries)` comparing legacy Qdrant retrieval results against the new `KnowledgeRetrievalService` (PG FTS + shared Qdrant collection).
   - Verify tenant isolation: assert zero cross-workspace leakage and zero quarantined document leakage.
   - Verify reconciliation: `COUNT(DocumentChunk WHERE version.status = 'READY') == COUNT(Qdrant points for version)`.
3. **Phase C (Cutover)**: Switch `GraphBuilderService`, `SearchService`, and `vectorKnowledgeBaseTool` to use `KnowledgeRetrievalService` exclusively.

---

## 5. Phased Implementation Roadmap

| Phase | Scope | Verification Gate |
| :--- | :--- | :--- |
| **Phase 2** | Prisma schema extensions & SQL migration | `prisma migrate` + schema constraint tests |
| **Phase 3** | Unified `KnowledgeBaseService` & Clerk/PG ACLs | RBAC & tenant isolation unit/integration tests |
| **Phase 4** | `ObjectStorageService` (R2/S3) + `KnowledgeIngestionService` + 10 file processors + Cheerio source | File processor & ingestion deduplication/versioning tests |
| **Phase 5** | Guardrails & malware/injection scanning + quarantine | Prompt-injection & quarantine tests |
| **Phase 6** | Shared Qdrant Collection Registry & tenant/version filters | Qdrant filtering & isolation tests |
| **Phase 7** | PostgreSQL `IndexOutbox` worker (`SKIP LOCKED`), retries, rebuilds, reconciliation | Outbox retry, stale-lock, deletion, & rebuild tests |
| **Phase 8** | Hybrid `KnowledgeRetrievalService` (Vector + PG FTS + RRF) + LangGraph integration | Retrieval relevance & E2E LangGraph tests |
| **Phase 9** | Legacy crawler & Qdrant backfill + dual-read validation | Migration & dual-read parity tests |
| **Phase 10** | Legal KB alignment (object storage refs + canonical PG citations) | Legal retrieval & citation tests |
| **Phase 11** | Frontend KMS UI in `../AI-Matrix` | Frontend Vitest & typecheck |
| **Phase 12** | Full test suite & delivery sign-off | `npm test` & `npm run typecheck` green |

# Centralized Knowledge Management & Storage Architecture

> **Status**: Phase 1 Audit Deliverable  
> **Scope**: `AI-Matrix-backend` (Fastify + TypeScript + Prisma/PostgreSQL + Qdrant + MongoDB + LangGraph.js + Clerk) and `AI-Matrix` (Vite + React)

---

## 1. Executive Summary & Audit Findings

An audit of `AI-Matrix-backend` reveals that partial Knowledge Base, Crawler, Guardrails, and Legal Research primitives already exist, but they are fragmented and violate several locked architectural decisions:

| Area | Current State (Observed) | Gap Against Target Architecture |
| :--- | :--- | :--- |
| **Knowledge Services** | Two overlapping services: `src/modules/knowledge/knowledge-base.service.ts` and `src/modules/knowledge/knowledge.service.ts`. | Must consolidate into a unified `KnowledgeBaseService` with full CRUD, `PLATFORM`/`WORKSPACE`/`USER` scopes, member ACLs, and agent attachments. |
| **Qdrant Collections** | Per-KB collections (`kb_<hash>_<name>`), per-crawler collections (`sanitizeCollectionName(crawler.name)`), `website_content`, and `legal_knowledge_base`. | Violates shared-collection-by-embedding-model rule. Must migrate to shared collections keyed by `(embeddingModel, vectorSize, distance)` via a Collection Registry. |
| **Canonical Text & Chunks** | `KnowledgeDocument` stores metadata only; `CrawledPage` / `CrawledChunk` store hashes and `qdrantPointId` only. Canonical text is missing from PG for non-legal docs. | Must store all extracted document text (`DocumentVersion.extractedText`) and canonical chunks (`DocumentChunk.content`) in PostgreSQL. |
| **Object Storage (R2/S3)** | `src/services/storage.service.ts` is a Qdrant vector storage budget estimator, **not** an R2/S3 client. No `@aws-sdk/client-s3` dependency exists. Legal docs store raw binary/text in MongoDB `LegalRawDocument`. | Must implement a private R2/S3-compatible `ObjectStorageService` (with a local/in-memory adapter for offline/test environments) and store all original uploaded/crawled files privately. |
| **Indexing Pipeline** | `KnowledgeBaseService.ingestTextDocument` and `CrawlService` upsert directly to Qdrant synchronously without transactions or outbox. | Must use a PostgreSQL Transactional Outbox (`IndexOutbox` + `EmbeddingJob`) processed by `SELECT FOR UPDATE SKIP LOCKED` workers (no Redis/BullMQ). |
| **Retrieval** | `KnowledgeRetrievalService` performs Qdrant vector search only; `SearchService` queries Qdrant across KBs and unlinked crawlers. | Must implement hybrid retrieval (Qdrant vector + PostgreSQL `tsvector` FTS + RRF + optional reranking) with PG authorization and version validation. |
| **Security & Guardrails** | `GuardrailsOrchestrator` exists (`src/modules/guardrails/`), with `SecurityScan` & `SecurityEvent` models, used at `RETRIEVED_CONTEXT` stage and inline in `QdrantService.upsertChunks`. | Must integrate Guardrails + malware/injection scanning into ingestion & retrieval pipelines, track document/version `SecurityScan` links, and enforce quarantine. |
| **Legal Knowledge** | `src/modules/legal-research/` already stores canonical provisions in PG (`LegalProvisionVersion.exactText`) and uses `HybridLegalSearchService` + `hydrateLegalEvidence`. | Must align `LegalSource`/`LegalDocument` with private object storage references (replacing `rawMongoId` dependency) and shared/registered Qdrant collection policies without breaking existing legal routes. |
| **Frontend** | Separate sibling Vite + React 18 app at `../AI-Matrix`. | Phase 11 will add KMS UI views in `../AI-Matrix` respecting Clerk workspace RBAC. |

---

## 2. Current System Inventory

### 2.1 Authentication & Tenancy (`src/middleware/auth.ts`)
- **Identity Provider**: Clerk (`@clerk/fastify`).
- **Workspace Resolution**: `getWorkspaceContext(request)` extracts `userId`, `orgId`, `orgRole`, `orgPermissions`, and computes `workspaceId = orgId || userId`.
- **Roles**: `org:admin`, `org:editor`, `org:member` (`WORKSPACE_ADMIN_ROLES`, `WORKSPACE_EDITOR_ROLES`, `WORKSPACE_MEMBER_ROLES`). Personal workspaces (`!isOrganization`) treat the authenticated user as owner.
- **Database Note**: There are **no** `User` or `Workspace` tables in `prisma/schema.prisma`; all ownership/tenant columns (`workspaceId`, `ownerUserId`, `createdByUserId`) are Clerk string IDs.

### 2.2 Database Models (`prisma/schema.prisma`)
- **Crawler Models**: `Crawler`, `CrawlRun`, `CrawledPage`, `CrawledChunk`, `CrawlRunPage`.
  - `Crawler` already has `scope` (`KnowledgeScope`), `workspaceId`, and `knowledgeBaseId` (nullable).
  - `CrawledChunk` stores `qdrantPointId`, `chunkIndex`, `contentHash`, `tokenCount` (no text).
- **Agent Models**: `Agent`, `AgentVersion`, `AgentApproval`, `AgentKnowledgeBase`, `AgentSkill`, `AgentToolGrant`.
  - `Agent` has `workspaceId`, `ownerUserId`, `visibility` (`PERSONAL | WORKSPACE`), `activeVersionId`.
  - `AgentKnowledgeBase` links `Agent` / `AgentVersion` to `KnowledgeBase` with `retrievalConfig` and `isEnabled`.
- **Knowledge Models (v1)**: `KnowledgeBase`, `KnowledgeDocument`, `AgentKnowledgeBase`.
  - `KnowledgeScope` currently supports only `PLATFORM | WORKSPACE`.
  - `KnowledgeDocument` lacks `DocumentVersion`, `DocumentChunk`, `KnowledgeSource`, `DocumentAccess`, `KnowledgeBaseMember`, `EmbeddingJob`, and `IndexOutbox`.
- **Legal Models**: `LegalSource`, `LegalIngestionRun`, `DiscoveredLegalDocument`, `LegalDocument`, `LegalDocumentVersion`, `LegalProvision`, `LegalProvisionVersion`, `LegalProvisionChunk`, `LegalAmendment`, `LegalJudgment`, `LegalCitation`, `LegalRelationship`.
- **Guardrails Models**: `GuardrailPolicy`, `SecurityProviderConfig`, `SecurityScan`, `SecurityEvent`, `ToolApproval`.

### 2.3 Vector Store & Embeddings (`src/services/qdrant.service.ts`, `src/services/embedding.service.ts`)
- **Embedding Model**: `gemini-embedding-001` (Google GenAI) with `outputDimensionality: 768` (`DEFAULT_CONFIG.QDRANT_VECTOR_SIZE = 768`, `Cosine` distance). `MockEmbeddingProvider` is used in `NODE_ENV=test` when no API key is present.
- **Point IDs**: Deterministic UUIDs via `generatePointId(pageId, chunkIndex)` (`src/utils/hashing.ts`).
- **Payload Indexes**: `knowledgeBaseId`, `workspaceId`, `scope`, `status` (keyword).

### 2.4 LangGraph Runtime & Retrieval (`src/modules/runtime/`)
- `GraphBuilderService.buildGraph` (`src/modules/runtime/graph-builder.service.ts`) dynamically binds `search_knowledge_base` when `config.knowledgeBaseIds.length > 0`, calling `knowledgeRetrievalService.retrieve(...)`.
- `AgentRuntimeService` (`src/modules/runtime/agent-runtime.service.ts`) persists checkpoints and long-term memory in MongoDB (`MongoCheckpointer`, `SanitizingCheckpointSaver`, `LongTermMemory`).
- Legacy `vectorKnowledgeBaseTool` (`src/tools/vectorKnowledgeBaseTool.ts`) routes through `searchService.search` (`src/modules/search/search.service.ts`).

---

## 3. Target KMS Architecture

### 3.1 Core Principles (Locked)
1. **PostgreSQL is the Single Source of Truth** for all knowledge metadata, permissions, extracted document text, canonical chunks, FTS indexes, and outbox state.
2. **Private Object Storage (R2/S3)** stores all original binary/raw files (`objectKey`, `bucket`, `sha256`, `sizeBytes`, `mimeType`). Private URLs are never exposed directly to agents or unauthenticated clients.
3. **Qdrant is a Rebuildable Retrieval Index**: Shared collections are keyed by `(embeddingModel, vectorSize, distance)` (e.g., `kms_gemini_embedding_001_768_cosine`). Payloads carry mandatory tenant/scope/version filters and optional denormalized text; authorization is **always** enforced in PostgreSQL before and after vector search.
4. **Transactional Outbox (No Redis/BullMQ)**: `DocumentVersion`, `DocumentChunk`, `EmbeddingJob`, and `IndexOutbox` rows are written in a single Prisma `$transaction`. Background workers claim jobs using `SELECT ... FOR UPDATE SKIP LOCKED` with exponential backoff and stale-lock recovery.
5. **MongoDB Scope Unchanged**: MongoDB remains dedicated to LangGraph checkpoints (`LangGraphCheckpoint`), chat threads (`ChatThread`), agent run logs (`AgentRun`), and long-term memory (`LongTermMemory`).

### 3.2 Target Data Flow

```mermaid
flowchart LR
    Upload["Upload / URL / Crawler"] --> ObjStore["Private R2/S3 Storage"]
    Upload --> Extract["Document Processor\n(PDF, DOCX, XLSX, PPTX, HTML, TXT, MD, Media)"]
    Extract --> SecIngest["Guardrails & Malware Scan"]
    SecIngest -->|Quarantine| Quarantined["DocumentVersion: QUARANTINED"]
    SecIngest -->|Clean| Tx["PostgreSQL $transaction"]
    Tx --> DV["DocumentVersion\n(extractedText, sha256)"]
    Tx --> DC["DocumentChunk\n(content, tsvector, metadata)"]
    Tx --> Outbox["IndexOutbox + EmbeddingJob\n(PENDING)"]
    Outbox -->|SKIP LOCKED Worker| Embed["EmbeddingService"]
    Embed --> Qdrant["Shared Qdrant Collection\n(by model + dims)"]
    Qdrant -->|Verified| Ready["DocumentVersion: READY"]
```

### 3.3 Hybrid Retrieval & Security Flow

```mermaid
flowchart TD
    Agent["LangGraph Agent / API"] --> Auth["PG Permission Check\n(Clerk userId + workspaceId + KB Members + Agent Link)"]
    Auth --> Parallel
    subgraph Parallel["Hybrid Search"]
        Vec["Qdrant Vector Search\n(Mandatory tenant/scope/version filter)"]
        FTS["PostgreSQL FTS\n(websearch_to_tsquery on DocumentChunk)"]
    end
    Parallel --> RRF["Reciprocal Rank Fusion (RRF) + Optional Reranker"]
    RRF --> Hydrate["PG Canonical Hydration & Active Version Check"]
    Hydrate --> Guard["Guardrails RETRIEVED_CONTEXT Scan"]
    Guard --> Citations["Verified Chunks + Citations (untrustedData: true)"]
```

### 3.4 Target Module Layout (`src/modules/knowledge/`)
- `knowledge-base.service.ts`: Unified KB lifecycle, scopes (`PLATFORM`, `WORKSPACE`, `USER`), `KnowledgeBaseMember` ACLs, `KnowledgeBaseAgent` attachments.
- `knowledge-ingestion.service.ts`: Common ingestion interface, deduplication, versioning, resumable processing, and transactional persistence.
- `processors/`: Pluggable `DocumentProcessor` registry for `PDF`, `DOCX`, `XLSX`, `PPTX`, `HTML` (Cheerio), `TXT`, `Markdown`, `Images`, `Audio`, `Video`.
- `object-storage.service.ts` (under `src/services/`): R2/S3-compatible private object storage with local filesystem/memory fallback for dev/test.
- `knowledge-security.service.ts`: Malware + Guardrails prompt-injection scanning, provenance & trust classification, quarantine management.
- `qdrant-collection-registry.service.ts`: Shared collection management by `(embeddingModel, vectorSize, distance)`.
- `index-outbox.worker.ts`: PostgreSQL `SKIP LOCKED` worker for embedding, Qdrant upsert, async deletion, stale-lock recovery, and reconciliation.
- `knowledge-retrieval.service.ts`: Hybrid search (Vector + PG FTS + RRF), PG authorization, canonical hydration, and citation formatting.
- `knowledge-migration.service.ts`: Legacy crawler & Qdrant migration + dual-read validation.

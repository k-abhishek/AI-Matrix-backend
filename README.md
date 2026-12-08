# AI Matrix — Backend Service & Autonomous Agent Platform

A production-grade, high-throughput backend for the **AI Matrix** platform. Built with **Fastify 5**, **TypeScript**, **LangGraph**, **Prisma ORM (PostgreSQL)**, **MongoDB (Mongoose)**, and **Qdrant Vector Database**, this service orchestrates configurable AI agents, LangGraph stateful execution with Human-in-the-Loop (HITL) approvals, automated website crawling, knowledge base ingestion, vector embedding generation, and an extensible **Model Context Protocol (MCP)** and **Connector Platform**.

---

## Architecture Overview

```
                      ┌───────────────────────────────────────┐
                      │ Frontend Clients (Web / Next.js / API)│
                      └──────────────────┬────────────────────┘
                                         │ HTTP / JSON / SSE (REST & OpenAPI)
                                         ▼
                      ┌───────────────────────────────────────┐
                      │        Fastify 5 API Gateway          │
                      │  - Clerk Auth & Workspace Tenancy     │
                      │  - SSRF Hardening & Schema Validation │
                      │  - Swagger / OpenAPI Documentation    │
                      └───────┬──────────────┬─────────────┬──┘
                              │              │             │
              ┌───────────────┘              │             └────────────────┐
              ▼                              ▼                              ▼
┌───────────────────────────┐  ┌───────────────────────────┐  ┌───────────────────────────┐
│     PostgreSQL / Prisma   │  │    MongoDB / Mongoose     │  │       Qdrant Vector DB    │
│ - Agents, Versions, Skills│  │ - Multi-Turn Chat Threads │  │ - 768-dim Embeddings      │
│ - Knowledge Bases & Docs  │  │ - LangGraph Checkpoints   │  │ - Vector Similarity Index │
│ - Crawlers & Crawl Runs   │  │ - Long-Term Agent Memory  │  │ - 4 GiB Budget Enforcement│
│ - Connectors & Vault      │  │ - Agent Runs & Tool Logs  │  └───────────────────────────┘
│ - Legal Research Corpus   │  └───────────────────────────┘
└───────────────────────────┘
              │                              │                              │
              ▼                              ▼                              ▼
┌───────────────────────────┐  ┌───────────────────────────┐  ┌───────────────────────────┐
│ Ingestion & Crawl Engine  │  │  LangGraph Agent Runtime  │  │ Unified Connector / MCP   │
│ - Sitemap XML Discovery   │  │ - Stateful Graph & HITL   │  │ - Model Context Protocol  │
│ - Cheerio / PDF / DOCX    │  │ - Multi-Provider LLMs     │  │ - Streamable HTTP & SSE   │
│ - Google GenAI Embeddings │  │   (Gemini, Groq, OpenAI,  │  │ - Native (Slack, Gmail,   │
│ - Knowledge & Legal RAG   │  │    Anthropic, Ollama)     │  │   GitHub, Notion, Jira,   │
│ - Incremental Delta Crawl │  │ - Skills & Memory Binding │  │   ClickUp) & OAuth PKCE   │
└───────────────────────────┘  └───────────────────────────┘  └───────────────────────────┘
```

### Technology Stack

| Layer | Technology | Description |
|---|---|---|
| **Runtime & Language** | Node.js 20/22 LTS, TypeScript | Type-safe domain models, DTOs, and runtime validation |
| **HTTP Framework** | Fastify 5 | High-throughput async web framework with encapsulated plugins & SSE streaming |
| **Relational Database** | PostgreSQL via Prisma 6.4.1 | Agents, versions, skills, knowledge bases, crawlers, connectors, and legal corpus |
| **Document Store** | MongoDB via Mongoose 9.12.1 | Chat threads, LangGraph checkpoints, long-term memory, and execution run logs |
| **Vector Database** | Qdrant (via `@langchain/qdrant`) | HNSW vector indexing, cosine similarity, payload filtering |
| **Embeddings** | Google Generative AI (`text-embedding-004`) | 768-dimension semantic embeddings via `@langchain/google-genai` |
| **Agent Orchestration** | LangGraph & LangChain (`@langchain/langgraph`, `@langchain/core`) | Stateful agent graphs, HITL interrupts, and multi-provider LLMs (Gemini, Groq, OpenAI, Anthropic, Ollama) |
| **Tool Integration** | `@modelcontextprotocol/sdk` (MCP) | Model Context Protocol client for stdio, HTTP-SSE, and Streamable HTTP |
| **Authentication** | Clerk (`@clerk/fastify`) | Multi-tenant authentication, organization/workspace tenancy, and JWT verification |
| **Content & Document Parsing** | Cheerio, `fast-xml-parser`, `pdf-parse`, `mammoth` | HTML content extraction, recursive XML sitemap parsing, PDF and DOCX ingestion |
| **Web Search & Enrichment** | Exa Search, Brandfetch | External web search grounding and domain brand/logo enrichment |
| **Security & Cryptography** | Node.js `crypto` (AES-256-GCM) | Encrypted credential vault with unique IVs, auth tags, and key rotation |
| **API Documentation** | `@fastify/swagger`, `@fastify/swagger-ui` | Auto-generated OpenAPI 3.0 specs and interactive UI at `/documentation` |
| **Testing** | Vitest | Fast unit and integration tests |

---

## Key Backend Capabilities

### 1. Configurable Agents, LangGraph Runtime & HITL Approvals
- **Versioned Agent Lifecycle**: Create, draft, validate, publish, duplicate, archive, roll back, and revoke immutable `AgentVersion` snapshots.
- **LangGraph Stateful Execution**: Compiles dynamic agent graphs (`graph-builder.service.ts`) with MongoDB-backed checkpointing (`LangGraphCheckpoint`), iteration limits, and streaming SSE responses.
- **Human-in-the-Loop (HITL) Approvals**: Supports interrupting tool calls that require user confirmation (`APPROVE`, `EDIT_APPROVE`, `REJECT`) and resuming execution seamlessly via `/api/approvals`, `/api/agents/approvals/:approvalId/resolve`, or `/api/chat/approve`.
- **Cross-Thread Long-Term Memory**: Persists and manages per-user, per-agent memories across threads (`LongTermMemory`).
- **Execution Observability**: Tracks `AgentRun` records and tool execution logs for run inspection.

### 2. Knowledge Bases & Skills Platform
- **Tenant-Isolated Knowledge Bases**: Create workspace knowledge bases, ingest text/documents, test retrieval quality, and attach knowledge bases to specific agents.
- **Modular Skills**: Author custom skills with draft, validate, publish, and isolated dry-run test workflows, and attach skills to agent drafts.

### 3. Web Crawler & Vector Ingestion Engine
- **Recursive Sitemap Discovery**: Parses XML sitemaps and nested `<sitemapindex>` files, sanitizes tracking parameters, and filters by host and glob patterns (`includePatterns` / `excludePatterns`).
- **SSRF Hardening**: Custom `FetcherService` and `ssrf-guard` block private network ranges (`127.0.0.0/8`, `10.0.0.0/8`, `192.168.0.0/16`, `172.16-31.x.x`), cloud metadata endpoints (`169.254.169.254`, `metadata.google.internal`), and redirect loops.
- **Content Cleaning & Token-Aware Chunking**: Strips boilerplate using Cheerio and splits extracted text into ~700-token blocks with 100-token overlaps while respecting sentence boundaries.
- **Incremental Crawling & Deduplication**: Computes SHA-256 content hashes to skip unchanged pages on re-crawls and clean up orphaned vectors.
- **Qdrant Storage Budget Enforcement**: Tracks vector collection sizes against a configurable ceiling (default 4 GiB) and halts ingestion at 85% capacity with `PARTIALLY_COMPLETED`.
- **Crash Recovery**: Manages `PENDING`, `RUNNING`, `COMPLETED`, `CANCELLED`, and `INTERRUPTED` states with `AbortController` cancellation.

### 4. Semantic Search & Conversational RAG Chat
- **Unified Vector Search**: Executes cosine similarity queries against Qdrant with configurable score thresholds and metadata payloads.
- **Streaming Conversational Chat**: Multi-turn chat threads stored in MongoDB with SSE streaming (`/api/chat/stream`), sliding context window management, citation tracking, and Exa web search / knowledge base grounding.

### 5. Unified Connector & MCP Platform
- **Model Context Protocol (MCP)**: Native integration with `@modelcontextprotocol/sdk` supporting **Streamable HTTP**, **Legacy HTTP SSE**, and **stdio** transports.
- **Native & Custom Connectors**: Built-in adapters for **Slack**, **Gmail**, **GitHub**, **Notion**, **Jira**, and **ClickUp**, alongside custom REST and arbitrary MCP servers.
- **AES-256-GCM Credential Vault**: Encrypts API keys, bearer tokens, and OAuth credentials with unique IVs and auth tags.
- **OAuth 2.0 PKCE Engine**: End-to-end authorization code grant with code verifiers, state validation, token exchange, and token refresh.
- **Agent Bindings & Execution**: Bind specific connections and tool permissions to agents with rate limiting and audit logging.

### 6. Indian Legal Research Module
- **Specialized Legal RAG**: Dedicated `src/modules/legal-research` pipeline featuring a LangGraph research workflow, hybrid search, canonical evidence hydration, temporal and jurisdiction reasoning, citation validation, and a corpus ingestion script (`npm run legal:ingest`).

---

## REST API Reference

All API routes are prefixed under `/api`.

### General & Health
| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/api` | API status and documentation link |
| `GET` | `/api/health` | Service liveness probe (uptime, status, timestamp) |
| `GET` | `/api/health/ready` | Readiness check (PostgreSQL and Qdrant connectivity) |
| `GET` | `/api/ready` | Redirects to `/api/health/ready` |
| `GET` | `/documentation` | Interactive Swagger / OpenAPI documentation UI (`/docs` redirects here) |

### Agents, Runtime, Memory & Observability
| Method | Endpoint | Description |
|---|---|---|
| `POST` | `/api/agents` | Create a new configurable agent with an initial draft |
| `GET` | `/api/agents` | List agents accessible in the workspace |
| `GET` | `/api/agents/:agentId` | Get agent details and versions |
| `PATCH` | `/api/agents/:agentId` | Update agent metadata or draft configuration |
| `DELETE` | `/api/agents/:agentId` | Archive an agent |
| `POST` | `/api/agents/:agentId/duplicate` | Duplicate an agent into a new personal draft |
| `POST` | `/api/agents/:agentId/validate` | Validate the current draft configuration |
| `POST` | `/api/agents/:agentId/publish` | Publish validated draft as an immutable `AgentVersion` |
| `POST` | `/api/agents/:agentId/rollback` | Roll back active version to a previously published version |
| `GET` | `/api/agents/:agentId/versions` | List all versions for an agent |
| `POST` | `/api/agents/:agentId/versions/:versionId/revoke` | Revoke a published agent version |
| `POST` | `/api/agents/:agentId/execute` | Execute a configured agent |
| `GET` | `/api/agents/:agentId/runs` | List execution runs for an agent |
| `GET` | `/api/agents/runs/:runId` | Inspect execution events and tool logs for a run |
| `POST` | `/api/agents/approvals/:approvalId/resolve` | Approve or reject a pending HITL approval |
| `GET` | `/api/agents/:agentId/memories` | List cross-thread memories for the user and agent |
| `DELETE` | `/api/agents/:agentId/memories` | Clear cross-thread memories for the user and agent |

### HITL Approvals
| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/api/approvals` | List pending HITL approvals for the current workspace/user |
| `POST` | `/api/approvals/:approvalId/resolve` | Resolve a pending HITL approval (`APPROVE`, `EDIT_APPROVE`, `REJECT`) |

### Knowledge Bases & Skills
| Method | Endpoint | Description |
|---|---|---|
| `POST` | `/api/knowledge-bases` | Create a workspace knowledge base |
| `GET` | `/api/knowledge-bases` | List accessible knowledge bases |
| `GET` | `/api/knowledge-bases/:kbId` | Get knowledge base details |
| `POST` | `/api/knowledge-bases/:kbId/documents` | Ingest a text document into a knowledge base |
| `POST` | `/api/knowledge-bases/:kbId/test-retrieval` | Test tenant-isolated retrieval on a knowledge base |
| `GET` | `/api/agents/:agentId/knowledge-bases` | List knowledge bases attached to an agent |
| `POST` | `/api/agents/:agentId/knowledge-bases` | Attach a knowledge base to an agent |
| `DELETE` | `/api/agents/:agentId/knowledge-bases/:kbId` | Detach a knowledge base from an agent |
| `POST` | `/api/skills` | Create a custom skill |
| `GET` | `/api/skills` | List available skills |
| `GET` | `/api/skills/:skillId` | Get skill details and versions |
| `PATCH` | `/api/skills/:skillId` | Update skill draft |
| `POST` | `/api/skills/:skillId/validate` | Validate skill draft |
| `POST` | `/api/skills/:skillId/publish` | Publish skill version |
| `POST` | `/api/skills/:skillId/test` | Test skill in an isolated dry run |
| `POST` | `/api/agents/:agentId/skills` | Attach a skill to an agent draft |
| `DELETE` | `/api/agents/:agentId/skills/:skillId` | Detach a skill from an agent draft |

### Crawlers & Crawl Runs
| Method | Endpoint | Description |
|---|---|---|
| `POST` | `/api/crawlers` | Create a new crawler configuration |
| `GET` | `/api/crawlers` | List all crawler configurations |
| `GET` | `/api/crawlers/:id` | Get crawler configuration and summary stats |
| `PATCH` | `/api/crawlers/:id` | Update crawler configuration |
| `DELETE` | `/api/crawlers/:id` | Delete crawler and purge associated Qdrant vectors |
| `POST` | `/api/crawlers/:id/crawl` | Trigger an incremental crawl run (`202 Accepted`) |
| `POST` | `/api/crawlers/:id/crawl/full` | Trigger a full re-crawl (forces re-embedding) |
| `POST` | `/api/crawlers/:id/cancel` | Cooperatively abort an active crawl run |
| `GET` | `/api/crawlers/:crawlerId/metrics` | Get detailed storage and page metrics |
| `GET` | `/api/crawl-runs` | List crawl runs with pagination |
| `GET` | `/api/crawl-runs/:runId` | Get crawl run status, timing, and storage metrics |
| `GET` | `/api/crawl-runs/:runId/progress` | Real-time progress polling endpoint for active runs |
| `GET` | `/api/crawl-runs/:runId/pages` | Paginated page-level crawl logs |

### Semantic Search & Conversational Chat
| Method | Endpoint | Description |
|---|---|---|
| `POST` | `/api/search` | Execute unified semantic vector search |
| `POST` | `/api/chat` | Initialize a chat thread |
| `POST` | `/api/chat/stream` | Stream chat message response via SSE |
| `POST` | `/api/chat/approve` | Resolve pending tool approval and stream resumed turn |
| `GET` | `/api/chat` | List all chat threads for the current workspace/user |
| `GET` | `/api/chat/:chatId` | Get full message history and citations for a thread |
| `DELETE` | `/api/chat/:chatId` | Delete a conversation thread |

### Connector Platform, MCP, OAuth & Brands
| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/api/connectors` | List available connector definitions (native, MCP, custom) |
| `GET` | `/api/connectors/:id` | Get details and configuration schema for a connector |
| `POST` | `/api/connections` | Create a new connection instance |
| `POST` | `/api/connections/connect` | Create and immediately connect a connection |
| `GET` | `/api/connections` | List active connections in the workspace |
| `GET` | `/api/connections/:id` | Get connection details, tools, and discovery status |
| `PATCH` | `/api/connections/:id` | Update connection configuration or enabled tools |
| `DELETE` | `/api/connections/:id` | Delete a connection and revoke credentials |
| `POST` | `/api/connections/:id/refresh` | Refresh connection credentials/tokens |
| `POST` | `/api/connections/:id/discover` | Discover tools, resources, and prompts |
| `GET` | `/api/connections/:id/tools` | List discovered tools for a connection |
| `GET` | `/api/connections/:id/resources` | List discovered resources for a connection |
| `GET` | `/api/connections/:id/prompts` | List discovered prompts for a connection |
| `POST` | `/api/connections/:id/test` | Test connectivity to the remote service / MCP server |
| `POST` | `/api/connections/:id/execute` | Execute a tool provided by this connection |
| `POST` | `/api/mcp/discover` | Probe and discover remote MCP server capabilities |
| `POST` | `/api/mcp/test` | Test connectivity to a remote MCP server |
| `POST` | `/api/connections/:id/auth` | Initiate OAuth 2.0 PKCE flow or save API credentials |
| `GET` | `/api/oauth/callback` | OAuth 2.0 authorization callback endpoint |
| `GET` | `/api/agents/:agentId/connectors` | List connector bindings for an agent |
| `POST` | `/api/agents/:agentId/connectors` | Bind a connector connection to an agent |
| `PATCH` | `/api/agents/:agentId/connectors/:connectionId` | Update agent connector binding permissions |
| `DELETE` | `/api/agents/:agentId/connectors/:connectionId` | Unbind connector connection from an agent |
| `GET` | `/api/brands/:domain` | Retrieve brand metadata and logos via Brandfetch |

---

## Environment Configuration

Configuration is validated on startup via **Zod** (`src/config/env.ts`). Create a `.env` file in the project root:

```bash
cp .env.example .env
```

| Variable | Type | Default | Description |
|---|---|---|---|
| `NODE_ENV` | String | `development` | Environment mode (`development`, `production`, `test`) |
| `PORT` | Number | `4000` | Application server port |
| `LOG_LEVEL` | String | `info` | Pino log level (`debug`, `info`, `warn`, `error`) |
| `CORS_ORIGIN` | String | `""` | Comma-separated list of allowed origins |
| **Authentication & Vault** | | | |
| `CLERK_PUBLISHABLE_KEY` | String | `""` | Clerk publishable key |
| `CLERK_SECRET_KEY` | String | `""` | Clerk backend secret key |
| `ENCRYPTION_MASTER_KEY` | String | `""` | 32-byte hex key for AES-256-GCM Credential Vault |
| **Databases** | | | |
| `DATABASE_URL` | String | *(Required)* | PostgreSQL connection string |
| `MONGODB_URL` | String | `mongodb://localhost:27017/chat` | MongoDB connection string |
| `QDRANT_URL` | String | `http://localhost:6333` | Qdrant vector database URL |
| `QDRANT_API_KEY` | String | `""` | Optional Qdrant API key |
| `QDRANT_COLLECTION` | String | `website_content` | Qdrant vector collection name |
| `QDRANT_VECTOR_SIZE` | Number | `768` | Embedding dimension (768 for `text-embedding-004`) |
| `QDRANT_DISTANCE` | String | `Cosine` | Vector distance metric (`Cosine`, `Euclid`, `Dot`) |
| **Embeddings & LLMs** | | | |
| `EMBEDDING_PROVIDER` | String | `google` | Embeddings provider (`google`) |
| `EMBEDDING_MODEL` | String | `text-embedding-004` | Google embedding model |
| `EMBEDDING_BATCH_SIZE` | Number | `32` | Batch size for embedding generation |
| `GOOGLE_API_KEY` | String | `""` | Google Generative AI API key (required for embeddings) |
| `AGENT_PROVIDER` | String | `auto` | LLM provider (`google`, `groq`, `openai`, `anthropic`, `ollama`, `auto`) |
| `AGENT_MODEL` | String | `gemini-3.5-flash-lite` | Chat LLM model identifier |
| `GEMINI_API_KEY` | String | `""` | Google Gemini API key |
| `GROQ_API_KEY` | String | `""` | Groq API key |
| `OPENAI_API_KEY` | String | `""` | OpenAI API key |
| `ANTHROPIC_API_KEY` | String | `""` | Anthropic Claude API key |
| `OLLAMA_URL` | String | `""` | Ollama server base URL (for local models) |
| `OLLAMA_MODEL` | String | `""` | Ollama model name |
| `OLLAMA_NUM_CTX` | Number | `32768` | Ollama context window size |
| **Crawler Engine** | | | |
| `CRAWLER_MAX_CONCURRENCY` | Number | `3` | Max concurrent worker fetches per crawl |
| `CRAWLER_REQUEST_TIMEOUT_MS` | Number | `15000` | HTTP fetch timeout in milliseconds |
| `CRAWLER_MAX_PAGES_PER_RUN` | Number | `1000` | Hard cap on pages per crawl run |
| `CRAWLER_MAX_RESPONSE_BYTES` | Number | `5242880` | Max response body size (5 MB) |
| `CRAWLER_MAX_REDIRECTS` | Number | `5` | Maximum redirects allowed |
| `CRAWLER_DEFAULT_DELAY_MS` | Number | `500` | Courtesy delay between HTTP requests |
| `CHUNK_SIZE` | Number | `700` | Target tokens per text chunk |
| `CHUNK_OVERLAP` | Number | `100` | Overlap tokens between consecutive chunks |
| **Storage, OAuth & Integrations** | | | |
| `QDRANT_STORAGE_BUDGET_BYTES` | Number | `4294967296` | 4 GiB storage ceiling |
| `QDRANT_STORAGE_STOP_THRESHOLD_PERCENT` | Number | `85` | Ingestion halt threshold (85% of budget) |
| `BRANDFETCH_API_KEY` | String | `""` | Optional Brandfetch API key for logo enrichment |
| `EXA_API_KEY` | String | `""` | Optional Exa Web Search API key |
| `OAUTH_REDIRECT_BASE_URL` | String | `http://localhost:4000/api/oauth/callback` | OAuth redirect endpoint |
| `FRONTEND_REDIRECT_BASE_URL` | String | `http://localhost:5173/connector` | Frontend landing URL after OAuth flow |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | String | `""` | Google OAuth credentials |
| `SLACK_CLIENT_ID` / `SLACK_CLIENT_SECRET` | String | `""` | Slack OAuth credentials |
| `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` | String | `""` | GitHub OAuth credentials |
| `NOTION_CLIENT_ID` / `NOTION_CLIENT_SECRET` | String | `""` | Notion OAuth credentials |
| `JIRA_CLIENT_ID` / `JIRA_CLIENT_SECRET` | String | `""` | Jira OAuth credentials |
| `CLICKUP_CLIENT_ID` / `CLICKUP_CLIENT_SECRET` | String | `""` | ClickUp OAuth credentials |

---

## Getting Started

### Prerequisites
- **Node.js**: v20 or v22 LTS
- **Docker**: For running PostgreSQL (`docker-compose.yml`)
- **MongoDB** & **Qdrant**: Local instances or hosted URLs configured in `.env`

### 1. Start PostgreSQL (Docker Compose)
Launch PostgreSQL in the background:

```bash
docker compose up -d
```

Ensure MongoDB (`MONGODB_URL`) and Qdrant (`QDRANT_URL`) are also running and reachable.

### 2. Install Dependencies
```bash
npm install
```

### 3. Configure Database & Prisma
Run Prisma migrations, generate the Prisma Client, and optionally seed data:

```bash
# Run database migrations
npm run prisma:migrate

# Generate Prisma Client
npm run prisma:generate

# (Optional) Seed database
npm run db:seed

# (Optional) Open Prisma Studio database GUI
npm run prisma:studio
```

### 4. Start Development Server
```bash
npm run dev
```

The server starts at `http://localhost:4000`. You can explore the interactive API documentation at:
- **Swagger UI**: [http://localhost:4000/documentation](http://localhost:4000/documentation)

---

## Build, Test & Scripts

```bash
# Typecheck TypeScript codebase without emitting JS
npm run typecheck

# Run test suite via Vitest
npm run test

# Build production distribution (runs prisma generate + tsc)
npm run build

# Start production server
npm run start

# Ingest Indian legal knowledge corpus
npm run legal:ingest
```

---

## Project Structure

```
AI-Matrix-backend/
├── prisma/
│   ├── migrations/               # PostgreSQL schema migrations
│   ├── schema.prisma             # Authoritative Prisma schema (Agents, KBs, Skills, Crawlers, Connectors, Legal)
│   └── seed.ts                   # Database seed script
├── src/
│   ├── app.ts                    # Fastify application factory, plugins, CORS & Swagger
│   ├── server.ts                 # Server entry point & graceful shutdown hooks
│   ├── config/
│   │   ├── constants.ts          # Default configuration parameters
│   │   └── env.ts                # Zod environment schema & runtime parser
│   ├── lib/
│   │   ├── errors.ts             # Centralized application error classes & error handler
│   │   ├── logger.ts             # Pino logger instance & Fastify request logger
│   │   ├── mongoose.ts           # MongoDB connection lifecycle manager
│   │   ├── prisma.ts             # Singleton Prisma client instance
│   │   ├── network/              # SSRF guard & IP verification
│   │   └── vault/                # AES-256-GCM Credential Vault service
│   ├── middleware/
│   │   ├── auth.ts               # Clerk authentication & workspace verification
│   │   └── notFound.ts           # 404 handler
│   ├── models/                   # Mongoose models (AgentRun, ChatThread, ConnectorExecutionLog,
│   │                             # LangGraphCheckpoint, LegalRawDocument, LongTermMemory)
│   ├── modules/                  # Feature domain modules
│   │   ├── adapters/             # Native (Slack, Gmail, GitHub, Notion, Jira, ClickUp), REST & MCP adapters
│   │   ├── agents/               # Configurable agent lifecycle, versioning & connector bindings
│   │   ├── approvals/            # HITL approval management
│   │   ├── capabilities/         # Agent capability resolution
│   │   ├── chat/                 # Conversational RAG agent & SSE streaming
│   │   ├── connections/          # Workspace connections lifecycle & operations
│   │   ├── connectors/           # Connector catalog registry & metadata
│   │   ├── crawl-runs/           # Crawl run progress tracking & page logs
│   │   ├── crawlers/             # Crawler CRUD & execution triggers
│   │   ├── execution/            # Unified tool execution engine & rate limiter
│   │   ├── knowledge/            # Tenant-isolated knowledge bases & document ingestion
│   │   ├── legal-research/       # LangGraph Indian legal research & ingestion pipeline
│   │   ├── mcp/                  # MCP discovery, transport manager & runtime
│   │   ├── memory/               # Cross-thread long-term memory service
│   │   ├── observability/        # Agent run tracing & inspection
│   │   ├── runtime/              # LangGraph builder, caching & MongoDB checkpointing
│   │   ├── search/               # Semantic vector search service & controller
│   │   └── skills/               # Custom skills lifecycle & dry-run testing
│   ├── routes/                   # Fastify route registrations (mounted under /api)
│   ├── services/                 # Core services (Sitemap, Fetcher, ContentExtractor, Chunking,
│   │                             # Embedding, Qdrant, Storage, ModelFactory, WebSearch, Brandfetch)
│   ├── tools/                    # LangChain tools
│   ├── types/                    # Shared TypeScript interfaces & DTOs
│   └── utils/                    # Utility functions (hashing, progress, schema converter)
├── tests/
│   ├── integration/              # API and subsystem integration tests
│   └── unit/                     # Unit tests for runtime, services, vault, and utilities
├── docker-compose.yml            # Local PostgreSQL container
├── package.json                  # Dependencies, scripts, and package metadata
├── tsconfig.json                 # TypeScript compiler configuration
└── .env.example                  # Sample environment configuration
```

---

## License

MIT

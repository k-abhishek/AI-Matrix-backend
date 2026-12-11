# Centralized Hybrid AI Guardrails — Deployment Guide

## 1. Environment Variables

Configure the following environment variables in production:

| Variable | Required | Description |
|---|---|---|
| `ENCRYPTION_MASTER_KEY` | **Yes (Prod)** | 32-byte hex (64 chars) or base64 key used by `CredentialVaultService` (AES-256-GCM) to encrypt workspace Azure keys and `ToolApproval` parameters. |
| `DATABASE_URL` | **Yes** | PostgreSQL connection string for Prisma (`GuardrailPolicy`, `SecurityProviderConfig`, `SecurityScan`, `SecurityEvent`, `ToolApproval`). |
| `MONGODB_URL` | **Yes** | MongoDB connection string for LangGraph checkpoints (`MongoCheckpointSaver`) and `LongTermMemory`. |
| `QDRANT_URL` / `QDRANT_API_KEY` | **Yes** | Qdrant vector store URL and optional API key for tenant-isolated retrieval with trust/provenance metadata. |
| `AZURE_CONTENT_SAFETY_ENDPOINT` | Optional | Default Azure AI Content Safety endpoint (e.g., `https://<resource>.cognitiveservices.azure.com`). Can also be configured per workspace via `PUT /api/guardrails/providers/azure-prompt-shields`. |
| `AZURE_CONTENT_SAFETY_KEY` | Optional | Default Azure AI Content Safety API key. |
| `AZURE_CONTENT_SAFETY_API_VERSION` | Optional | Defaults to `2024-09-01`. |
| `GUARDRAILS_SEMANTIC_ENABLED` | Optional | Set `true` to enable the optional local semantic classifier (`Ollama`). |
| `OLLAMA_URL` / `OLLAMA_MODEL` | Optional | Self-hosted Ollama endpoint/model for local semantic classification. |

---

## 2. Database Migration

Apply the guardrails Prisma migration before starting the server:

```bash
npx prisma migrate deploy
npx prisma generate
```

---

## 3. Security Modes

- **`HYBRID` (Default):** Runs `LocalDeterministicDetector` (Unicode/encoding normalization + deterministic rules), `AzurePromptShieldsProvider` (with secret redaction and `userPrompt` / `documents` separation), and optional `SemanticClassifierProvider`.
- **`LOCAL_ONLY`:** Disables all external detection providers (`isExternal: true`) so no prompts or documents leave your infrastructure. Configure per workspace via `PUT /api/guardrails/policy` with `{ "policy": { "mode": "LOCAL_ONLY" } }`.

---

## 4. Running Security Verification & CI Gates

```bash
# Typecheck + build
npm run typecheck
npm run build

# Guardrails unit, API, and E2E security suite
npm run test:security

# Promptfoo red-team security suite (9 attack categories + control)
npm run test:promptfoo
```

The GitHub Actions workflow in `.github/workflows/security-gate.yml` runs all four gates automatically on every push and pull request to `main` / `master`.

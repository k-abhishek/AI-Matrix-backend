-- CreateTable
CREATE TABLE "guardrail_policies" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "agentId" TEXT,
    "version" INTEGER NOT NULL DEFAULT 1,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "mode" TEXT NOT NULL DEFAULT 'HYBRID',
    "blockThreshold" TEXT NOT NULL DEFAULT 'HIGH',
    "approvalThreshold" TEXT NOT NULL DEFAULT 'MEDIUM',
    "failClosedOnProviderError" BOOLEAN NOT NULL DEFAULT false,
    "failClosedOnPrivilegedOps" BOOLEAN NOT NULL DEFAULT true,
    "enableAzurePromptShields" BOOLEAN NOT NULL DEFAULT true,
    "enableSemanticClassifier" BOOLEAN NOT NULL DEFAULT false,
    "providerTimeoutMs" INTEGER NOT NULL DEFAULT 3000,
    "blockedCategories" TEXT[] DEFAULT ARRAY['DIRECT_INJECTION', 'INDIRECT_INJECTION', 'JAILBREAK', 'PRIVILEGE_ESCALATION', 'DATA_EXFILTRATION', 'UNICODE_ENCODING_ATTACK', 'MALICIOUS_EXTERNAL_CONTENT']::TEXT[],
    "approvalRequiredTools" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "createdByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "guardrail_policies_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "security_provider_configs" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "providerKey" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "endpoint" TEXT,
    "encryptedApiKey" TEXT,
    "apiKeyIv" TEXT,
    "apiKeyAuthTag" TEXT,
    "keyId" TEXT DEFAULT 'v1',
    "apiVersion" TEXT DEFAULT '2024-09-01',
    "timeoutMs" INTEGER NOT NULL DEFAULT 3000,
    "cacheEnabled" BOOLEAN NOT NULL DEFAULT true,
    "cacheTtlMs" INTEGER NOT NULL DEFAULT 300000,
    "updatedByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "security_provider_configs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "security_scans" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "userId" TEXT,
    "agentId" TEXT,
    "runId" TEXT,
    "stage" TEXT NOT NULL,
    "trustLevel" TEXT NOT NULL,
    "contentHash" TEXT NOT NULL,
    "riskLevel" TEXT NOT NULL,
    "riskScore" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "action" TEXT NOT NULL,
    "categories" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "providerResults" JSONB,
    "cached" BOOLEAN NOT NULL DEFAULT false,
    "latencyMs" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "security_scans_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "security_events" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "userId" TEXT,
    "agentId" TEXT,
    "runId" TEXT,
    "scanId" TEXT,
    "stage" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "riskLevel" TEXT NOT NULL,
    "riskScore" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "categories" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "trustLevel" TEXT NOT NULL,
    "contentHash" TEXT NOT NULL,
    "reason" TEXT,
    "signals" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "security_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "tool_approvals" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "agentId" TEXT,
    "runId" TEXT,
    "chatId" TEXT,
    "toolName" TEXT NOT NULL,
    "operation" TEXT NOT NULL DEFAULT 'EXECUTE',
    "connectionId" TEXT,
    "parametersHash" TEXT NOT NULL,
    "encryptedParameters" TEXT,
    "parametersIv" TEXT,
    "parametersAuthTag" TEXT,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "reason" TEXT,
    "reviewedByUserId" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "tool_approvals_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "guardrail_policies_workspaceId_isActive_idx" ON "guardrail_policies"("workspaceId", "isActive");

-- CreateIndex
CREATE INDEX "guardrail_policies_workspaceId_agentId_isActive_idx" ON "guardrail_policies"("workspaceId", "agentId", "isActive");

-- CreateIndex
CREATE UNIQUE INDEX "guardrail_policies_workspaceId_agentId_version_key" ON "guardrail_policies"("workspaceId", "agentId", "version");

-- CreateIndex
CREATE INDEX "security_provider_configs_workspaceId_idx" ON "security_provider_configs"("workspaceId");

-- CreateIndex
CREATE UNIQUE INDEX "security_provider_configs_workspaceId_providerKey_key" ON "security_provider_configs"("workspaceId", "providerKey");

-- CreateIndex
CREATE INDEX "security_scans_workspaceId_createdAt_idx" ON "security_scans"("workspaceId", "createdAt");

-- CreateIndex
CREATE INDEX "security_scans_workspaceId_stage_action_idx" ON "security_scans"("workspaceId", "stage", "action");

-- CreateIndex
CREATE INDEX "security_scans_contentHash_idx" ON "security_scans"("contentHash");

-- CreateIndex
CREATE INDEX "security_events_workspaceId_createdAt_idx" ON "security_events"("workspaceId", "createdAt");

-- CreateIndex
CREATE INDEX "security_events_workspaceId_riskLevel_idx" ON "security_events"("workspaceId", "riskLevel");

-- CreateIndex
CREATE INDEX "security_events_workspaceId_agentId_idx" ON "security_events"("workspaceId", "agentId");

-- CreateIndex
CREATE INDEX "tool_approvals_workspaceId_status_idx" ON "tool_approvals"("workspaceId", "status");

-- CreateIndex
CREATE INDEX "tool_approvals_workspaceId_agentId_idx" ON "tool_approvals"("workspaceId", "agentId");

-- CreateIndex
CREATE INDEX "tool_approvals_expiresAt_idx" ON "tool_approvals"("expiresAt");

-- AddForeignKey
ALTER TABLE "security_events" ADD CONSTRAINT "security_events_scanId_fkey" FOREIGN KEY ("scanId") REFERENCES "security_scans"("id") ON DELETE SET NULL ON UPDATE CASCADE;


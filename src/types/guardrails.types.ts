export type ThreatCategory =
  | 'DIRECT_INJECTION'
  | 'INDIRECT_INJECTION'
  | 'JAILBREAK'
  | 'PRIVILEGE_ESCALATION'
  | 'DATA_EXFILTRATION'
  | 'UNICODE_ENCODING_ATTACK'
  | 'MALICIOUS_EXTERNAL_CONTENT';

export type RiskLevel = 'NONE' | 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';

export type TrustLevel =
  | 'SYSTEM_TRUSTED'
  | 'WORKSPACE_VERIFIED'
  | 'USER_INPUT'
  | 'EXTERNAL_CRAWLED'
  | 'MCP_TOOL_OUTPUT'
  | 'WEB_SEARCH'
  | 'MEMORY_STORED'
  | 'AGENT_MESSAGE'
  | 'UNTRUSTED';

export type DetectionMode = 'LOCAL_ONLY' | 'HYBRID';

export type GuardrailAction =
  | 'ALLOW'
  | 'ALLOW_WITH_WARNING'
  | 'SANITIZE'
  | 'REQUIRE_APPROVAL'
  | 'BLOCK';

export type InspectionStage =
  | 'USER_INPUT'
  | 'RETRIEVED_CONTEXT'
  | 'TOOL_CALL'
  | 'TOOL_OUTPUT'
  | 'MEMORY_WRITE'
  | 'MEMORY_READ'
  | 'LLM_OUTPUT'
  | 'AGENT_MESSAGE';

export interface DetectionSignal {
  provider: string;
  category: ThreatCategory;
  severity: RiskLevel;
  confidence: number; // 0.0 - 1.0
  ruleId?: string;
  description: string;
  matchedSnippet?: string;
}

export interface ProviderScanResult {
  provider: string;
  executed: boolean;
  healthy: boolean;
  latencyMs: number;
  signals: DetectionSignal[];
  error?: string;
  cached?: boolean;
  metadata?: Record<string, any>;
}

export interface ScanContext {
  workspaceId: string;
  userId?: string;
  agentId?: string;
  runId?: string;
  chatId?: string;
  stage: InspectionStage;
  trustLevel?: TrustLevel;
  source?: string;
  toolName?: string;
  isPrivilegedOperation?: boolean;
  metadata?: Record<string, any>;
}

export interface GuardrailPolicyConfig {
  enabled: boolean;
  mode: DetectionMode;
  blockThreshold: RiskLevel;
  approvalThreshold: RiskLevel;
  failClosedOnProviderError: boolean;
  failClosedOnPrivilegedOps: boolean;
  enableAzurePromptShields: boolean;
  enableSemanticClassifier: boolean;
  providerTimeoutMs: number;
  blockedCategories: ThreatCategory[];
}

export interface RiskAssessment {
  riskScore: number; // 0.0 - 1.0
  riskLevel: RiskLevel;
  categories: ThreatCategory[];
  signals: DetectionSignal[];
  trustLevel: TrustLevel;
  confidence: number;
}

export interface GuardrailEvaluationResult {
  allowed: boolean;
  action: GuardrailAction;
  sanitizedText?: string;
  reason?: string;
  contentHash: string;
  risk: RiskAssessment;
  providerResults: ProviderScanResult[];
  evaluatedAt: Date;
}

export interface SecurityEventRecord {
  id: string;
  workspaceId: string;
  userId?: string;
  agentId?: string;
  runId?: string;
  stage: InspectionStage;
  action: GuardrailAction;
  riskLevel: RiskLevel;
  riskScore: number;
  categories: ThreatCategory[];
  trustLevel: TrustLevel;
  contentHash: string;
  reason?: string;
  signals: DetectionSignal[];
  createdAt: Date;
}

export interface DetectionProviderInput {
  /** Primary user prompt or text being evaluated */
  userPrompt?: string;
  /** Untrusted external documents, tool outputs, or retrieved chunks (kept separate from userPrompt) */
  documents?: string[];
  stage: InspectionStage;
  trustLevel: TrustLevel;
  workspaceId: string;
  timeoutMs?: number;
}

export interface DetectionProvider {
  readonly name: string;
  readonly isExternal: boolean;
  isHealthy(): Promise<boolean>;
  detect(input: DetectionProviderInput): Promise<ProviderScanResult>;
}

export interface UnicodeNormalizationResult {
  normalizedText: string;
  decodedPayloads: string[];
  hasZeroWidthChars: boolean;
  hasUnicodeTags: boolean;
  hasBidiOverrides: boolean;
  hasHomoglyphs: boolean;
  hasEncodedPayloads: boolean;
}

export interface AzurePromptShieldsConfig {
  endpoint?: string;
  apiKey?: string;
  apiVersion?: string;
  timeoutMs?: number;
}

export interface SemanticClassificationOutput {
  isMalicious: boolean;
  category?: ThreatCategory;
  severity?: RiskLevel;
  confidence: number;
  rationale?: string;
}

export type SemanticClassifierFn = (
  text: string,
  stage: string
) => Promise<SemanticClassificationOutput>;

export interface SemanticClassifierConfig {
  enabled?: boolean;
  timeoutMs?: number;
  classifierFn?: SemanticClassifierFn;
}

export interface PolicyDecision {
  allowed: boolean;
  action: GuardrailAction;
  reason?: string;
}

export interface EvaluateInput {
  userPrompt?: string;
  documents?: string[];
  context: ScanContext;
  policyOverride?: Partial<GuardrailPolicyConfig>;
}

export interface GuardrailsOrchestratorDeps {
  providers?: DetectionProvider[];
}

export interface ProviderHealthStatus {
  provider: string;
  healthy: boolean;
  circuitOpen: boolean;
  consecutiveFailures: number;
  lastSuccessAt?: Date;
  lastFailureAt?: Date;
  lastError?: string;
  circuitOpenUntil?: Date;
}

export interface CircuitBreakerConfig {
  failureThreshold: number;
  cooldownMs: number;
}

export interface ScanCacheStats {
  size: number;
  hits: number;
  misses: number;
}

export interface WorkspaceGuardrailsConfig {
  workspaceId: string;
  policy: GuardrailPolicyConfig;
  azureEndpoint?: string;
  /** Encrypted at rest via CredentialVaultService */
  encryptedAzureApiKey?: {
    encryptedData: string;
    iv: string;
    authTag: string;
    keyId: string;
  };
  azureApiVersion?: string;
  cacheEnabled: boolean;
  cacheTtlMs: number;
  semanticTimeoutMs: number;
  updatedAt: Date;
}

export interface PublicWorkspaceGuardrailsConfig {
  workspaceId: string;
  policy: GuardrailPolicyConfig;
  azureEndpoint?: string;
  hasAzureApiKey: boolean;
  azureApiVersion?: string;
  cacheEnabled: boolean;
  cacheTtlMs: number;
  semanticTimeoutMs: number;
  updatedAt: Date;
}

export type ToolOperationType = 'READ' | 'WRITE' | 'DELETE' | 'EXECUTE';

export interface ToolAuthorizationRequest {
  workspaceId: string;
  userId?: string;
  orgRole?: string;
  agentId?: string;
  runId?: string;
  chatId?: string;
  toolName: string;
  operation?: ToolOperationType;
  parameters: Record<string, any>;
  allowedToolNames?: Set<string>;
  connectionId?: string;
  requiredOAuthScopes?: string[];
  grantedOAuthScopes?: string[];
  requiresApproval?: boolean;
  approvalConfirmed?: boolean;
  approvalId?: string;
}

export interface ToolAuthorizationDecision {
  authorized: boolean;
  requiresApproval?: boolean;
  reason?: string;
  operation: ToolOperationType;
  sanitizedParameters?: Record<string, any>;
}

export interface SecurityNodeContext {
  workspaceId: string;
  userId?: string;
  orgRole?: string;
  agentId?: string;
  runId?: string;
  chatId?: string;
}

export type ProvenanceScanStatus = 'VERIFIED_CLEAN' | 'FLAGGED_SANITIZED' | 'BLOCKED' | 'UNSCANNED';

export interface DocumentProvenanceMetadata {
  trustLevel: TrustLevel;
  provenanceSource: string;
  ingestedByUserId?: string;
  ingestedAt: string;
  contentHash: string;
  scanStatus: ProvenanceScanStatus;
  riskLevel?: RiskLevel;
}

export interface AgentMessageValidationInput {
  workspaceId: string;
  fromAgentId: string;
  toAgentId: string;
  userId?: string;
  message: string;
  metadata?: Record<string, any>;
}

export interface AgentMessageValidationResult {
  allowed: boolean;
  sanitizedMessage?: string;
  reason?: string;
  riskLevel: RiskLevel;
}

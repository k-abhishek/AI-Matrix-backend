export type SearchSourceType = 'company' | 'connector' | 'web';

export interface SearchFiltersInput {
  datasource?: string | string[];
  connectionIds?: string[];
  knowledgeBaseIds?: string[];
  metadata?: Record<string, unknown>;
}

export interface SearchQueryInput {
  query: string;
  limit?: number;
  page?: number;
  scoreThreshold?: number;
  collectionName?: string;
  crawlerName?: string;
  sources?: SearchSourceType[];
  filters?: SearchFiltersInput;
  workspaceId?: string;
  userId?: string;
  orgRole?: string;
}

export interface SearchResultItemMetadata {
  source?: SearchSourceType;
  crawlerId?: string;
  pageId?: string;
  knowledgeBaseId?: string;
  documentId?: string;
  url?: string;
  title?: string;
  chunkIndex?: number;
  contentHash?: string;
  crawledAt?: string;
  datasource?: string;
  connectionId?: string;
  connectionName?: string;
  connectorKey?: string;
  toolName?: string;
  publishedDate?: string;
  author?: string;
  provider?: string;
  icon?: string;
  iconWidth?: number;
  iconHeight?: number;
  [key: string]: unknown;
}

export interface SearchResultItem {
  id: string;
  source: SearchSourceType;
  priority: 1 | 2 | 3;
  score: number;
  title?: string;
  url?: string;
  content: string;
  metadata: SearchResultItemMetadata;
}

export interface SearchResponseMetadata {
  tookMs: number;
  sourcesQueried: SearchSourceType[];
  sourceCounts: {
    company: number;
    connector: number;
    web: number;
  };
  connectorsQueried: string[];
  connectorErrors?: Array<{
    connectionId: string;
    connectorKey: string;
    toolName: string;
    error: string;
  }>;
  webError?: string;
  datasourceFilter?: string | string[];
}

export interface SearchResponseData {
  query: string;
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  results: SearchResultItem[];
  metadata: SearchResponseMetadata;
}

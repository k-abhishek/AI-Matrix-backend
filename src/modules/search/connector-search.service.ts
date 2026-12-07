import prisma from '../../lib/prisma';
import logger from '../../lib/logger';
import executionEngineService, { ExecutionEngineService } from '../execution/execution-engine.service';
import { SearchResultItem } from '../../types/search.types';
import { optimizeIcon } from '../../utils/icon';

const CONNECTOR_SEARCH_TIMEOUT_MS = 10_000;
const DEFAULT_PER_CONNECTOR_LIMIT = 10;

export interface ConnectorSearchOptions {
  query: string;
  workspaceId: string;
  userId?: string;
  orgRole?: string;
  limitPerConnector?: number;
  datasource?: string | string[];
  connectionIds?: string[];
  timeoutMs?: number;
}

export interface ConnectorSearchError {
  connectionId: string;
  connectorKey: string;
  toolName: string;
  error: string;
}

export interface ConnectorSearchResponse {
  results: SearchResultItem[];
  totalCount: number;
  connectorsQueried: string[];
  errors: ConnectorSearchError[];
}

interface NormalizedConnectorOutput {
  items: SearchResultItem[];
  total?: number;
}

interface SearchTarget {
  toolName: string;
  buildParams: (query: string, limit: number) => Record<string, any>;
  normalize: (data: any, meta: ConnectorMeta) => NormalizedConnectorOutput;
}

interface ConnectorMeta {
  connectionId: string;
  connectionName: string;
  connectorKey: string;
  toolName: string;
  icon?: string;
}

function escapeJqlString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function escapeDriveQueryString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function extractNotionTitle(item: any): string {
  if (Array.isArray(item?.title)) {
    const text = item.title.map((t: any) => t?.plain_text || '').join('').trim();
    if (text) return text;
  }
  const props = item?.properties;
  if (props && typeof props === 'object') {
    for (const prop of Object.values(props) as any[]) {
      if (prop?.type === 'title' && Array.isArray(prop.title)) {
        const text = prop.title.map((t: any) => t?.plain_text || '').join('').trim();
        if (text) return text;
      }
    }
  }
  return item?.id ? `Notion ${item.object || 'item'} (${item.id})` : 'Notion item';
}

function extractNotionIcon(item: any): string | undefined {
  const icon = item?.icon;
  if (!icon) return undefined;
  if (typeof icon === 'string') return icon;
  return icon.external?.url || icon.file?.url || icon.emoji || undefined;
}

const GOOGLE_WORKSPACE_TARGETS: SearchTarget[] = [
  {
    toolName: 'list_messages',
    buildParams: (query, limit) => ({ q: query, maxResults: limit }),
    normalize: (data, meta) => {
      const messages = Array.isArray(data?.messages) ? data.messages : [];
      return {
        total: typeof data?.resultSizeEstimate === 'number' ? data.resultSizeEstimate : undefined,
        items: messages.map((msg: any, idx: number) => {
          const title = msg.subject || `Email ${msg.id || idx + 1}`;
          const content = msg.snippet || msg.body || title;
          const optimizedIcon = optimizeIcon(meta.icon);
          return {
            id: `gmail:${msg.id || idx}`,
            source: 'connector' as const,
            priority: 2 as const,
            score: 1,
            title,
            content,
            metadata: {
              source: 'connector',
              datasource: meta.connectorKey,
              product: 'gmail',
              connectionId: meta.connectionId,
              connectionName: meta.connectionName,
              connectorKey: meta.connectorKey,
              toolName: meta.toolName,
              messageId: msg.id,
              threadId: msg.threadId,
              from: msg.from,
              date: msg.date || msg.localDate,
              title,
              ...(optimizedIcon ?? {}),
            },
          };
        }),
      };
    },
  },
  {
    toolName: 'list_drive_files',
    buildParams: (query, limit) => {
      const escaped = escapeDriveQueryString(query);
      return {
        q: `(name contains '${escaped}' or fullText contains '${escaped}') and trashed = false`,
        pageSize: limit,
      };
    },
    normalize: (data, meta) => {
      const files = Array.isArray(data?.files) ? data.files : [];
      return {
        items: files.map((file: any, idx: number) => {
          const title = file.name || `Drive file ${file.id || idx + 1}`;
          const optimizedIcon = optimizeIcon(file.iconLink || meta.icon);
          return {
            id: `gdrive:${file.id || idx}`,
            source: 'connector' as const,
            priority: 2 as const,
            score: 1,
            title,
            url: file.webViewLink || undefined,
            content: `${title} (${file.mimeType || 'file'})`,
            metadata: {
              source: 'connector',
              datasource: meta.connectorKey,
              product: 'google-drive',
              connectionId: meta.connectionId,
              connectionName: meta.connectionName,
              connectorKey: meta.connectorKey,
              toolName: meta.toolName,
              fileId: file.id,
              mimeType: file.mimeType,
              modifiedTime: file.modifiedTime || file.modifiedTimeLocal,
              url: file.webViewLink,
              title,
              ...(optimizedIcon ?? {}),
            },
          };
        }),
      };
    },
  },
  {
    toolName: 'list_calendar_events',
    buildParams: (query, limit) => ({ q: query, maxResults: limit }),
    normalize: (data, meta) => {
      const events = Array.isArray(data?.items) ? data.items : [];
      return {
        items: events.map((ev: any, idx: number) => {
          const title = ev.summary || `Calendar event ${ev.id || idx + 1}`;
          const start = ev.localStart || ev.start?.dateTime || ev.start?.date;
          const end = ev.localEnd || ev.end?.dateTime || ev.end?.date;
          const content = [ev.description, start ? `Start: ${start}` : '', ev.location ? `Location: ${ev.location}` : '']
            .filter(Boolean)
            .join(' | ') || title;
          const optimizedIcon = optimizeIcon(meta.icon);
          return {
            id: `gcal:${ev.id || idx}`,
            source: 'connector' as const,
            priority: 2 as const,
            score: 1,
            title,
            url: ev.htmlLink || undefined,
            content,
            metadata: {
              source: 'connector',
              datasource: meta.connectorKey,
              product: 'google-calendar',
              connectionId: meta.connectionId,
              connectionName: meta.connectionName,
              connectorKey: meta.connectorKey,
              toolName: meta.toolName,
              eventId: ev.id,
              start,
              end,
              location: ev.location,
              url: ev.htmlLink,
              title,
              ...(optimizedIcon ?? {}),
            },
          };
        }),
      };
    },
  },
];

const NATIVE_SEARCH_TARGETS: Record<string, SearchTarget[]> = {
  notion: [
    {
      toolName: 'search',
      buildParams: (query, limit) => ({ query, page_size: limit }),
      normalize: (data, meta) => {
        const items = Array.isArray(data?.results) ? data.results : [];
        return {
          items: items.map((item: any, idx: number) => {
            const title = extractNotionTitle(item);
            const optimizedIcon = optimizeIcon(extractNotionIcon(item) || meta.icon);
            return {
              id: `notion:${item.id || idx}`,
              source: 'connector' as const,
              priority: 2 as const,
              score: 1,
              title,
              url: item.url || undefined,
              content: title,
              metadata: {
                source: 'connector',
                datasource: meta.connectorKey,
                connectionId: meta.connectionId,
                connectionName: meta.connectionName,
                connectorKey: meta.connectorKey,
                toolName: meta.toolName,
                objectType: item.object,
                lastEditedTime: item.last_edited_time,
                url: item.url,
                title,
                ...(optimizedIcon ?? {}),
              },
            };
          }),
        };
      },
    },
  ],
  jira: [
    {
      toolName: 'search_issues',
      buildParams: (query, limit) => ({
        jql: `text ~ "${escapeJqlString(query)}" ORDER BY updated DESC`,
        maxResults: limit,
      }),
      normalize: (data, meta) => {
        const issues = Array.isArray(data?.issues) ? data.issues : [];
        return {
          total: typeof data?.total === 'number' ? data.total : undefined,
          items: issues.map((issue: any, idx: number) => {
            const summary = issue?.fields?.summary || issue?.key || `Jira issue ${idx + 1}`;
            const description =
              typeof issue?.fields?.description === 'string'
                ? issue.fields.description
                : summary;
            const optimizedIcon = optimizeIcon(issue?.fields?.issuetype?.iconUrl || meta.icon);
            return {
              id: `jira:${issue.id || issue.key || idx}`,
              source: 'connector' as const,
              priority: 2 as const,
              score: 1,
              title: issue?.key ? `${issue.key}: ${summary}` : summary,
              url: issue?.self || undefined,
              content: description,
              metadata: {
                source: 'connector',
                datasource: meta.connectorKey,
                connectionId: meta.connectionId,
                connectionName: meta.connectionName,
                connectorKey: meta.connectorKey,
                toolName: meta.toolName,
                issueKey: issue.key,
                status: issue?.fields?.status?.name,
                priority: issue?.fields?.priority?.name,
                updatedAt: issue?.fields?.updated,
                title: summary,
                url: issue?.self,
                ...(optimizedIcon ?? {}),
              },
            };
          }),
        };
      },
    },
  ],
  github: [
    {
      toolName: 'search_code',
      buildParams: (query, limit) => ({ q: query, per_page: limit }),
      normalize: (data, meta) => {
        const items = Array.isArray(data?.items) ? data.items : [];
        return {
          total: typeof data?.total_count === 'number' ? data.total_count : undefined,
          items: items.map((item: any, idx: number) => {
            const repoName = item?.repository?.full_name || '';
            const title = repoName ? `${repoName}: ${item.path || item.name}` : item.name || `GitHub item ${idx + 1}`;
            const optimizedIcon = optimizeIcon(item?.repository?.owner?.avatar_url || meta.icon);
            return {
              id: `github:${item.sha || item.path || idx}`,
              source: 'connector' as const,
              priority: 2 as const,
              score: typeof item.score === 'number' ? Number(item.score.toFixed(4)) : 1,
              title,
              url: item.html_url || undefined,
              content: `${item.path || item.name || ''}${repoName ? ` (${repoName})` : ''}`,
              metadata: {
                source: 'connector',
                datasource: meta.connectorKey,
                connectionId: meta.connectionId,
                connectionName: meta.connectionName,
                connectorKey: meta.connectorKey,
                toolName: meta.toolName,
                path: item.path,
                repository: repoName || undefined,
                url: item.html_url,
                title,
                ...(optimizedIcon ?? {}),
              },
            };
          }),
        };
      },
    },
  ],
  'google-workspace': GOOGLE_WORKSPACE_TARGETS,
  gmail: GOOGLE_WORKSPACE_TARGETS,
};

function normalizeGenericToolResults(data: any, meta: ConnectorMeta): NormalizedConnectorOutput {
  const candidates = Array.isArray(data)
    ? data
    : Array.isArray(data?.results)
      ? data.results
      : Array.isArray(data?.items)
        ? data.items
        : data
          ? [data]
          : [];

  const total =
    typeof data?.total === 'number'
      ? data.total
      : typeof data?.total_count === 'number'
        ? data.total_count
        : undefined;

  return {
    total,
    items: candidates.map((item: any, idx: number) => {
      const isObject = item && typeof item === 'object';
      const title = isObject ? item.title || item.name || item.subject : undefined;
      const url = isObject ? item.url || item.html_url || item.webViewLink : undefined;
      const content = isObject
        ? item.content || item.text || item.snippet || item.description || JSON.stringify(item)
        : String(item);

      const optimizedIcon = optimizeIcon(
        (isObject && (item.icon || item.favicon || item.iconUrl)) || meta.icon,
        url,
      );

      return {
        id: `${meta.connectorKey}:${(isObject && item.id) || idx}`,
        source: 'connector' as const,
        priority: 2 as const,
        score: isObject && typeof item.score === 'number' ? Number(item.score.toFixed(4)) : 1,
        title,
        url,
        content,
        metadata: {
          source: 'connector',
          datasource: meta.connectorKey,
          connectionId: meta.connectionId,
          connectionName: meta.connectionName,
          connectorKey: meta.connectorKey,
          toolName: meta.toolName,
          ...(url ? { url } : {}),
          ...(title ? { title } : {}),
          ...(optimizedIcon ?? {}),
        },
      };
    }),
  };
}

export class ConnectorSearchService {
  constructor(private executionEngine: ExecutionEngineService = executionEngineService) {}

  /**
   * Queries all CONNECTED searchable connectors in the workspace (optionally filtered by datasource/connectionIds).
   */
  async search(options: ConnectorSearchOptions): Promise<ConnectorSearchResponse> {
    const {
      query,
      workspaceId,
      userId,
      orgRole,
      limitPerConnector = DEFAULT_PER_CONNECTOR_LIMIT,
      datasource,
      connectionIds,
      timeoutMs = CONNECTOR_SEARCH_TIMEOUT_MS,
    } = options;

    if (!workspaceId) {
      return { results: [], totalCount: 0, connectorsQueried: [], errors: [] };
    }

    const datasourceFilter = datasource
      ? (Array.isArray(datasource) ? datasource : [datasource])
          .map((d) => d.trim().toLowerCase())
          .filter(Boolean)
      : undefined;

    const connections = await prisma.connectorConnection.findMany({
      where: {
        workspaceId,
        status: 'CONNECTED',
        ...(connectionIds && connectionIds.length > 0 ? { id: { in: connectionIds } } : {}),
      },
      include: {
        connectorDefinition: true,
        tools: { where: { isEnabled: true } },
      },
    });

    const filteredConnections = connections.filter((conn) => {
      if (!datasourceFilter || datasourceFilter.length === 0) return true;
      const key = conn.connectorDefinition?.key?.toLowerCase() || '';
      const name = conn.name?.toLowerCase() || '';
      const id = conn.id.toLowerCase();
      const aliases = key === 'google-workspace' ? ['google-workspace', 'gmail', 'google'] : [key];
      return (
        aliases.some((alias) => datasourceFilter.includes(alias)) ||
        datasourceFilter.includes(name) ||
        datasourceFilter.includes(id)
      );
    });

    const tasks: Array<{
      connectionId: string;
      connectionName: string;
      connectorKey: string;
      icon?: string;
      target: SearchTarget;
    }> = [];

    for (const conn of filteredConnections) {
      const connectorKey = (conn.connectorDefinition?.key || '').toLowerCase();
      const icon = conn.connectorDefinition?.iconUrl || undefined;
      const nativeTargets = NATIVE_SEARCH_TARGETS[connectorKey];

      if (nativeTargets && nativeTargets.length > 0) {
        const enabledToolNames = new Set((conn.tools || []).map((t) => t.name));
        const applicableTargets =
          enabledToolNames.size > 0
            ? nativeTargets.filter((t) => enabledToolNames.has(t.toolName))
            : nativeTargets;

        for (const target of applicableTargets) {
          tasks.push({
            connectionId: conn.id,
            connectionName: conn.name,
            connectorKey,
            icon,
            target,
          });
        }
        continue;
      }

      // Generic fallback for MCP / Custom REST connectors that expose a search tool
      const searchTool = conn.tools?.find((t) => /search/i.test(t.name));
      if (searchTool) {
        tasks.push({
          connectionId: conn.id,
          connectionName: conn.name,
          connectorKey,
          icon,
          target: {
            toolName: searchTool.name,
            buildParams: (q, limit) => ({ query: q, limit }),
            normalize: normalizeGenericToolResults,
          },
        });
      }
    }

    if (tasks.length === 0) {
      return { results: [], totalCount: 0, connectorsQueried: [], errors: [] };
    }

    const settled = await Promise.allSettled(
      tasks.map(async (task) => {
        const execResult = await this.executionEngine.executeTool({
          connectionId: task.connectionId,
          toolName: task.target.toolName,
          parameters: task.target.buildParams(query, limitPerConnector),
          workspaceId,
          userId,
          orgRole,
          timeoutMs,
        });

        const meta: ConnectorMeta = {
          connectionId: task.connectionId,
          connectionName: task.connectionName,
          connectorKey: task.connectorKey,
          toolName: task.target.toolName,
          icon: task.icon,
        };

        if (!execResult.success) {
          throw new Error(execResult.error || `Tool '${task.target.toolName}' failed`);
        }

        const normalized = task.target.normalize(execResult.data, meta);
        return {
          connectorKey: task.connectorKey,
          items: normalized.items,
          total: typeof normalized.total === 'number'
            ? Math.max(normalized.items.length, normalized.total)
            : normalized.items.length,
        };
      }),
    );

    const results: SearchResultItem[] = [];
    let totalCount = 0;
    const connectorsQueried = new Set<string>();
    const errors: ConnectorSearchError[] = [];

    settled.forEach((outcome, idx) => {
      const task = tasks[idx];
      connectorsQueried.add(task.connectorKey);
      if (outcome.status === 'fulfilled') {
        results.push(...outcome.value.items);
        totalCount += outcome.value.total;
      } else {
        const message = outcome.reason?.message || 'Connector search failed';
        logger.warn(
          `[ConnectorSearchService] Search failed for ${task.connectorKey}.${task.target.toolName}: ${message}`,
        );
        errors.push({
          connectionId: task.connectionId,
          connectorKey: task.connectorKey,
          toolName: task.target.toolName,
          error: message,
        });
      }
    });

    return {
      results,
      totalCount,
      connectorsQueried: Array.from(connectorsQueried),
      errors,
    };
  }
}

export const connectorSearchService = new ConnectorSearchService();
export default connectorSearchService;

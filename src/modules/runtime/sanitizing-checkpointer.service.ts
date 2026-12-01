import { RunnableConfig } from '@langchain/core/runnables';
import {
  BaseCheckpointSaver,
  ChannelVersions,
  Checkpoint,
  CheckpointListOptions,
  CheckpointMetadata,
  CheckpointTuple,
  PendingWrite,
} from '@langchain/langgraph-checkpoint';
import { AIMessage, ToolMessage } from '@langchain/core/messages';
import mongoCheckpointSaver from './mongo-checkpointer.service';

export const TRANSIENT_REDACTED_PLACEHOLDER = '[TRANSIENT_CONTENT_REDACTED]';

/**
 * Wraps a BaseCheckpointSaver (e.g. MongoCheckpointSaver) and strips/redacts
 * tool arguments and outputs belonging to `transientDataOnly` connectors (such as Slack MCP)
 * before persisting checkpoints or pending writes to MongoDB.
 */
export class SanitizingCheckpointSaver extends BaseCheckpointSaver {
  constructor(
    private readonly inner: BaseCheckpointSaver = mongoCheckpointSaver,
    private readonly transientToolNames: Set<string> = new Set()
  ) {
    super();
  }

  private isTransientTool(toolName?: string): boolean {
    if (!toolName) return false;
    return this.transientToolNames.has(toolName);
  }

  private sanitizeMessage(msg: any, transientCallIds: Set<string>): any {
    if (!msg || typeof msg !== 'object') return msg;

    const msgType = typeof msg._getType === 'function' ? msg._getType() : msg.role || msg.type;
    const toolCalls = msg.tool_calls || msg.kwargs?.tool_calls;

    if (Array.isArray(toolCalls) && toolCalls.length > 0) {
      let modified = false;
      const sanitizedCalls = toolCalls.map((tc: any) => {
        if (this.isTransientTool(tc?.name)) {
          if (tc.id) transientCallIds.add(tc.id);
          modified = true;
          return { ...tc, args: { redacted: true } };
        }
        return tc;
      });

      if (modified) {
        if (msg instanceof AIMessage || typeof msg._getType === 'function') {
          return new AIMessage({
            content: msg.content,
            tool_calls: sanitizedCalls,
            additional_kwargs: msg.additional_kwargs,
            response_metadata: msg.response_metadata,
            id: msg.id,
            name: msg.name,
          });
        }
        if (msg.kwargs) {
          return { ...msg, kwargs: { ...msg.kwargs, tool_calls: sanitizedCalls } };
        }
        return { ...msg, tool_calls: sanitizedCalls };
      }
    }

    const name = msg.name || msg.kwargs?.name;
    const toolCallId = msg.tool_call_id || msg.kwargs?.tool_call_id;
    const isToolMessage =
      msgType === 'tool' ||
      msg instanceof ToolMessage ||
      (Array.isArray(msg.id) && msg.id.includes('ToolMessage'));

    if (isToolMessage && (this.isTransientTool(name) || (toolCallId && transientCallIds.has(toolCallId)))) {
      if (msg instanceof ToolMessage || typeof msg._getType === 'function') {
        return new ToolMessage({
          content: TRANSIENT_REDACTED_PLACEHOLDER,
          tool_call_id: toolCallId || 'unknown',
          name,
          id: msg.id,
        });
      }
      if (msg.kwargs) {
        return {
          ...msg,
          kwargs: { ...msg.kwargs, content: TRANSIENT_REDACTED_PLACEHOLDER },
        };
      }
      return { ...msg, content: TRANSIENT_REDACTED_PLACEHOLDER };
    }

    return msg;
  }

  private sanitizeMessagesArray(messages: any[]): any[] {
    const transientCallIds = new Set<string>();
    return messages.map((m) => this.sanitizeMessage(m, transientCallIds));
  }

  private sanitizeCheckpoint(checkpoint: Checkpoint): Checkpoint {
    if (this.transientToolNames.size === 0) return checkpoint;
    const channelValues = checkpoint.channel_values as Record<string, any> | undefined;
    if (!channelValues || !Array.isArray(channelValues.messages)) {
      return checkpoint;
    }

    return {
      ...checkpoint,
      channel_values: {
        ...channelValues,
        messages: this.sanitizeMessagesArray(channelValues.messages),
      },
    };
  }

  private sanitizeWriteValue(channel: string, value: any): any {
    if (this.transientToolNames.size === 0) return value;

    if (channel === 'messages') {
      if (Array.isArray(value)) {
        return this.sanitizeMessagesArray(value);
      }
      return this.sanitizeMessage(value, new Set());
    }

    if (channel === '__interrupt__' && Array.isArray(value)) {
      return value.map((item: any) => {
        if (item?.value && this.isTransientTool(item.value.toolName)) {
          return {
            ...item,
            value: {
              ...item.value,
              args: { redacted: true },
            },
          };
        }
        return item;
      });
    }

    return value;
  }

  getTuple(config: RunnableConfig): Promise<CheckpointTuple | undefined> {
    return this.inner.getTuple(config);
  }

  list(config: RunnableConfig, options?: CheckpointListOptions): AsyncGenerator<CheckpointTuple> {
    return this.inner.list(config, options);
  }

  put(
    config: RunnableConfig,
    checkpoint: Checkpoint,
    metadata: CheckpointMetadata,
    newVersions: ChannelVersions
  ): Promise<RunnableConfig> {
    const sanitized = this.sanitizeCheckpoint(checkpoint);
    return this.inner.put(config, sanitized, metadata, newVersions);
  }

  putWrites(
    config: RunnableConfig,
    writes: PendingWrite[],
    taskId: string,
    taskPath?: string
  ): Promise<void> {
    if (this.transientToolNames.size === 0) {
      return (this.inner as any).putWrites(config, writes, taskId, taskPath);
    }
    const sanitizedWrites: PendingWrite[] = writes.map(([channel, value]) => [
      channel,
      this.sanitizeWriteValue(String(channel), value),
    ]);
    return (this.inner as any).putWrites(config, sanitizedWrites, taskId, taskPath);
  }

  deleteThread(threadId: string): Promise<void> {
    return this.inner.deleteThread(threadId);
  }
}

import {
  completeChat,
  type ChatCompletionConfig,
  type ChatMessage,
  type FetchFn,
  type ToolCall,
  type ToolDefinition,
} from './api-client.ts';

export interface ChatTurnOptions {
  fetch: FetchFn;
  config: ChatCompletionConfig;
  messages: ChatMessage[];
  tools: ToolDefinition[];
  /** Executes one tool call. Throwing is safe: the error is fed back to the model as the result. */
  execute: (call: ToolCall) => Promise<string>;
  /** Called with the real error before it is replaced by a model-facing message. */
  onToolError?: (toolName: string, error: unknown) => void;
  sessionKey: string;
  /** Extra model round-trips allowed after the first call. One final tool-less call always follows. */
  maxToolRounds: number;
}

/**
 * Runs one user turn to completion, executing any tool calls the model asks for. The loop is
 * bounded: `maxToolRounds` rounds may call tools, then one final call is made without tools so the
 * model has to answer in text. Only the final text is returned.
 */
export async function runChatTurn(options: ChatTurnOptions): Promise<string> {
  const { fetch, config, tools, execute, sessionKey, maxToolRounds } = options;
  const messages = options.messages.slice();

  for (let round = 0; round < maxToolRounds; round++) {
    const result = await completeChat(fetch, config, { messages, tools }, sessionKey);
    const calls = result.message.tool_calls ?? [];
    if (calls.length === 0) {
      return requireText(result.message.content);
    }

    messages.push({
      role: 'assistant',
      content: result.message.content,
      tool_calls: calls,
    });

    for (const call of calls) {
      let content: string;
      try {
        content = await execute(call);
      } catch (error) {
        options.onToolError?.(call.function.name, error);
        const reason = error instanceof Error ? error.message : String(error);
        content = `Tool error: ${reason}. Tell the customer the service is temporarily unavailable; do not invent rates, quotes or statuses.`;
      }
      messages.push({ role: 'tool', tool_call_id: call.id, content });
    }
  }

  // The round budget is spent. Ask once more without tools, so the model cannot loop forever.
  const final = await completeChat(fetch, config, { messages }, sessionKey);
  return requireText(final.message.content);
}

function requireText(content: string | null): string {
  const text = typeof content === 'string' ? content.trim() : '';
  if (!text) throw new Error('AI API returned an empty or malformed reply');
  return text;
}

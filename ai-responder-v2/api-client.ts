import type { PluginNetResponse, PluginNetRequestInit } from '../types/openwa';

export interface ChatCompletionConfig {
  apiBaseUrl: string;
  apiKey: string;
  model: string;
  systemPrompt?: string;
  /** Sent as `max_tokens`; omitted when unset. */
  maxOutputTokens?: number;
  /** Fetch budget; unset leaves the host default (15 s). */
  timeoutMs?: number;
}

export type ChatRole = 'system' | 'user' | 'assistant' | 'tool';

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface ChatMessage {
  role: ChatRole;
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}

export interface ToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface CompletionRequest {
  messages: ChatMessage[];
  tools?: ToolDefinition[];
}

export interface CompletionResult {
  message: ChatMessage;
  finishReason?: string;
}

export type FetchFn = (url: string, init?: PluginNetRequestInit) => Promise<PluginNetResponse>;

// How much of a provider's error body goes into the thrown message, and so into the log line.
const ERROR_BODY_MAX = 200;

function redact(body: string, apiKey: string): string {
  return apiKey ? body.split(apiKey).join('***') : body;
}

function textContent(value: unknown): string | null {
  if (typeof value === 'string') return value;
  // A few providers return an array of content parts instead of a string.
  if (Array.isArray(value)) {
    const parts = value
      .map(part => (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string' ? (part as { text: string }).text : ''))
      .filter(Boolean);
    return parts.length ? parts.join('') : null;
  }
  return null;
}

function normalizeToolCalls(value: unknown): ToolCall[] {
  if (!Array.isArray(value)) return [];
  const calls: ToolCall[] = [];
  value.forEach((raw, index) => {
    if (!raw || typeof raw !== 'object') return;
    const call = raw as { id?: unknown; type?: unknown; function?: { name?: unknown; arguments?: unknown } };
    const fn = call.function;
    if (!fn || typeof fn.name !== 'string' || !fn.name.trim()) return;
    let args: string;
    if (typeof fn.arguments === 'string') args = fn.arguments;
    else if (fn.arguments && typeof fn.arguments === 'object') args = JSON.stringify(fn.arguments);
    else args = '{}';
    calls.push({
      id: typeof call.id === 'string' && call.id ? call.id : `call_${index}`,
      type: 'function',
      function: { name: fn.name.trim(), arguments: args },
    });
  });
  return calls;
}

/**
 * POSTs one Chat Completions request and returns the normalised assistant message.
 * Tool calls are returned to the caller, which is responsible for executing them.
 */
export async function completeChat(
  fetchFn: FetchFn,
  config: ChatCompletionConfig,
  request: CompletionRequest,
  sessionKey: string,
): Promise<CompletionResult> {
  const url = config.apiBaseUrl.replace(/\/+$/, '') + '/chat/completions';

  const payload = JSON.stringify({
    model: config.model,
    messages: request.messages,
    ...(config.maxOutputTokens ? { max_tokens: config.maxOutputTokens } : {}),
    ...(request.tools && request.tools.length ? { tools: request.tools, tool_choice: 'auto' } : {}),
  });

  const response = await fetchFn(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${config.apiKey}`,
      'x-opencode-session': sessionKey,
    },
    body: payload,
    timeoutMs: config.timeoutMs,
  });

  if (!response.ok) {
    throw new Error(`AI API failed with status ${response.status}: ${redact(response.body, config.apiKey).slice(0, ERROR_BODY_MAX)}`);
  }

  let parsed: {
    choices?: Array<{ message?: { content?: unknown; tool_calls?: unknown }; finish_reason?: unknown }>;
    error?: { message?: unknown };
  };
  try {
    parsed = JSON.parse(response.body);
  } catch {
    throw new Error('AI API returned invalid JSON');
  }

  if (parsed.error) {
    const message = typeof parsed.error.message === 'string' ? parsed.error.message : 'unknown error';
    throw new Error(`AI API error: ${redact(message, config.apiKey)}`);
  }

  const choice = parsed.choices?.[0];
  if (!choice || !choice.message) {
    throw new Error('AI API returned an empty or malformed reply');
  }

  const content = textContent(choice.message.content);
  const toolCalls = normalizeToolCalls(choice.message.tool_calls);
  if (content === null && toolCalls.length === 0) {
    throw new Error('AI API returned an empty or malformed reply');
  }

  return {
    message: {
      role: 'assistant',
      content,
      ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
    },
    finishReason: typeof choice.finish_reason === 'string' ? choice.finish_reason : undefined,
  };
}

/**
 * Single-turn helper kept for callers that only want text. Sends the system prompt and one
 * user message, then returns the assistant's text. Tool calls are not executed here.
 */
export async function fetchChatCompletion(
  fetchFn: FetchFn,
  config: ChatCompletionConfig,
  userMessage: string,
  sessionKey = 'kupapay-user',
): Promise<string> {
  const messages: ChatMessage[] = [];
  if (config.systemPrompt && config.systemPrompt.trim()) {
    messages.push({ role: 'system', content: config.systemPrompt.trim() });
  }
  messages.push({ role: 'user', content: userMessage });

  const result = await completeChat(fetchFn, config, { messages }, sessionKey);
  const text = typeof result.message.content === 'string' ? result.message.content.trim() : '';
  if (!text) throw new Error('AI API returned an empty or malformed reply');
  return text;
}

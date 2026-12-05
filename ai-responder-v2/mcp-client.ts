import type { PluginNetResponse, PluginNetRequestInit } from '../types/openwa';
import type { FetchFn } from './api-client.ts';

export interface McpConfig {
  /** Full MCP endpoint, e.g. https://gateway.example.com/api/v1/mcp */
  url: string;
  apiKey: string;
  /** Fetch budget; unset leaves the host default (15 s). */
  timeoutMs?: number;
}

const ERROR_BODY_MAX = 200;
let nextRequestId = 1;

function redact(body: string, apiKey: string): string {
  return apiKey ? body.split(apiKey).join('***') : body;
}

function toolResultText(result: {
  content?: unknown;
  structuredContent?: unknown;
  isError?: unknown;
}): string {
  // The Go MCP server returns structuredContent for typed tools plus a serialised JSON text
  // fallback. Prefer the structured value, so the model gets clean JSON.
  if (result.structuredContent !== undefined && result.structuredContent !== null) {
    return typeof result.structuredContent === 'string'
      ? result.structuredContent
      : JSON.stringify(result.structuredContent);
  }
  if (Array.isArray(result.content)) {
    const parts = result.content
      .map(part => (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string' ? (part as { text: string }).text : ''))
      .filter(Boolean);
    if (parts.length) return parts.join('\n');
  }
  return JSON.stringify(result);
}

/**
 * Calls one MCP tool over the Streamable HTTP transport. The KupaPay server runs in stateless
 * JSON-response mode, so a single `tools/call` POST is enough: no initialize handshake, no
 * Mcp-Session-Id and no SSE stream to drain.
 */
export async function callMcpTool(
  fetchFn: FetchFn,
  config: McpConfig,
  name: string,
  args: Record<string, unknown>,
): Promise<string> {
  const payload = JSON.stringify({
    jsonrpc: '2.0',
    id: nextRequestId++,
    method: 'tools/call',
    params: { name, arguments: args },
  });

  const response = await fetchFn(config.url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      // Required by the Streamable HTTP transport, even when the server answers with JSON.
      'Accept': 'application/json, text/event-stream',
      'Authorization': `Bearer ${config.apiKey}`,
    },
    body: payload,
    timeoutMs: config.timeoutMs,
  });

  if (!response.ok) {
    throw new Error(
      `MCP ${name} failed with status ${response.status}: ${redact(response.body, config.apiKey).slice(0, ERROR_BODY_MAX)}`,
    );
  }

  let parsed: {
    error?: { message?: unknown };
    result?: { content?: unknown; structuredContent?: unknown; isError?: unknown };
  };
  try {
    parsed = JSON.parse(response.body);
  } catch {
    throw new Error('MCP returned invalid JSON');
  }

  if (parsed.error) {
    const message = typeof parsed.error.message === 'string' ? parsed.error.message : 'unknown error';
    throw new Error(`MCP ${name} error: ${redact(message, config.apiKey)}`);
  }
  if (!parsed.result) {
    throw new Error(`MCP ${name} returned an empty result`);
  }

  const text = toolResultText(parsed.result);
  if (parsed.result.isError === true) {
    throw new Error(`MCP ${name} failed: ${text}`);
  }
  return text;
}

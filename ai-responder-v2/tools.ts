import type { FetchFn, ToolCall, ToolDefinition } from './api-client.ts';
import { callMcpTool, type McpConfig } from './mcp-client.ts';

/**
 * Tools exposed to the model. They mirror the KupaPay MCP server's schemas, with one deliberate
 * difference: `create_quote` does not take `identifier`. The model must never ask for or invent
 * the customer's WhatsApp id, so the executor injects the trusted sender id instead.
 */
export const KUPAPAY_TOOLS: ToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'get_exchange_rate',
      description:
        'Get the current KupaPay buy, mid, sell and cross rates for a Ghana/Côte d\'Ivoire pair. Use it as soon as the direction is clear.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['base', 'quote'],
        properties: {
          base: {
            type: 'string',
            enum: ['GHS', 'XOF'],
            description: 'Currency being converted from. GHS for Ghana, XOF for Côte d\'Ivoire.',
          },
          quote: {
            type: 'string',
            enum: ['GHS', 'XOF'],
            description: 'Currency being converted to. XOF for Côte d\'Ivoire, GHS for Ghana.',
          },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'create_quote',
      description:
        'Request a KupaPay quote for a known direction and positive amount. This creates a quote only; it never starts a transfer. The customer identifier is added automatically, so never ask for it.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['amount', 'source_currency', 'destination_currency'],
        properties: {
          amount: {
            type: 'string',
            description: 'Positive decimal amount in the source currency, e.g. "3000". No currency symbol.',
          },
          source_currency: {
            type: 'string',
            enum: ['GHS', 'XOF'],
            description: 'Currency the customer is sending.',
          },
          destination_currency: {
            type: 'string',
            enum: ['GHS', 'XOF'],
            description: 'Currency the customer is receiving.',
          },
        },
      },
    },
  },
];

export interface ToolExecutorContext {
  fetch: FetchFn;
  mcp: McpConfig;
  /** Trusted WhatsApp sender id from conversation metadata. Never model-supplied. */
  identifier: string;
}

const AMOUNT_PATTERN = /^(?:\d+(?:\.\d*)?|\.\d+)$/;

function supportedPair(source: string, destination: string): boolean {
  return (source === 'GHS' && destination === 'XOF') || (source === 'XOF' && destination === 'GHS');
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Executes one model-requested tool call and returns the tool result as text for the model.
 * Arguments are re-validated here, because the model is untrusted input.
 */
export async function executeToolCall(call: ToolCall, ctx: ToolExecutorContext): Promise<string> {
  const name = call.function.name;
  let args: Record<string, unknown>;
  try {
    const decoded: unknown = JSON.parse(call.function.arguments || '{}');
    args = decoded && typeof decoded === 'object' && !Array.isArray(decoded) ? (decoded as Record<string, unknown>) : {};
  } catch {
    throw new Error(`invalid JSON arguments for ${name}`);
  }

  if (name === 'get_exchange_rate') {
    const base = asString(args.base).toUpperCase();
    const quote = asString(args.quote).toUpperCase();
    if (!supportedPair(base, quote)) {
      throw new Error('unsupported currency pair; use GHS/XOF or XOF/GHS');
    }
    return callMcpTool(ctx.fetch, ctx.mcp, name, { base, quote });
  }

  if (name === 'create_quote') {
    const amount = asString(args.amount);
    const source = asString(args.source_currency).toUpperCase();
    const destination = asString(args.destination_currency).toUpperCase();
    if (!supportedPair(source, destination)) {
      throw new Error('unsupported currency pair; use GHS/XOF or XOF/GHS');
    }
    const value = Number(amount);
    if (!AMOUNT_PATTERN.test(amount) || !Number.isFinite(value) || value <= 0) {
      throw new Error('amount must be a positive decimal string');
    }
    const identifier = ctx.identifier.trim();
    if (!identifier) {
      throw new Error('customer identifier unavailable');
    }
    return callMcpTool(ctx.fetch, ctx.mcp, name, {
      amount,
      source_currency: source,
      destination_currency: destination,
      identifier,
    });
  }

  throw new Error(`unknown tool ${name}`);
}

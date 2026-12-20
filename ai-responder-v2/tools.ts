import type { FetchFn, ToolCall, ToolDefinition } from './api-client.ts';
import { callMcpTool, type McpConfig } from './mcp-client.ts';

/**
 * Tools exposed to the model. They mirror the KupaPay MCP server's schemas, with one deliberate
 * difference: `identifier` is never a model parameter. The executor injects the trusted WhatsApp
 * sender id, so the model can neither be asked for it nor invent it.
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
      name: 'list_payment_methods',
      description:
        'Fetch the payment methods KupaPay supports. Optionally filter by currency as the destination/receive currency of the transfer, and/or by direction. Present only the returned methods to the customer, using their exact alias or name. Do not promise a method works for this transfer until the Core API confirms it.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          currency: {
            type: 'string',
            enum: ['GHS', 'XOF'],
            description: 'Optional destination/receive currency: XOF for GHS_XOF (Ghana to Côte d\'Ivoire), GHS for XOF_GHS (Côte d\'Ivoire to Ghana).',
          },
          direction: {
            type: 'string',
            enum: ['GHS_XOF', 'XOF_GHS'],
            description: 'Optional transfer-direction filter: GHS_XOF for Ghana to Côte d\'Ivoire; XOF_GHS for Côte d\'Ivoire to Ghana.',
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
  {
    type: 'function',
    function: {
      name: 'create_transfer',
      description:
        'Create a transfer only after the customer explicitly confirms the details collected in the chat. Use the exact amount and direction the customer provided; no quote is needed. This starts a transfer in DRAFT; it does not confirm payment. The customer identifier is added automatically.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['amount', 'direction', 'confirmed', 'sender', 'beneficiary'],
        properties: {
          amount: {
            type: 'string',
            description: 'Positive decimal amount in the source currency, collected from the customer.',
          },
          direction: {
            type: 'string',
            enum: ['GHS_XOF', 'XOF_GHS'],
            description: 'GHS_XOF for Ghana to Côte d\'Ivoire; XOF_GHS for Côte d\'Ivoire to Ghana.',
          },
          confirmed: {
            type: 'boolean',
            description: 'Set true only after the customer explicitly confirms the collected transfer details. False is rejected.',
          },
          sender: {
            type: 'object',
            additionalProperties: false,
            required: ['name'],
            properties: {
              name: { type: 'string', maxLength: 128, description: 'Sender\'s full name.' },
              mobileNumber: { type: 'string', maxLength: 32, description: 'Sender\'s mobile number, when known.' },
              address: { type: 'string', maxLength: 256, description: 'Sender\'s address, when known.' },
            },
          },
          beneficiary: {
            type: 'object',
            additionalProperties: false,
            required: ['accountNumber', 'address', 'name', 'paymentMethod'],
            properties: {
              accountNumber: { type: 'string', maxLength: 64, description: 'Beneficiary bank account or mobile-money number.' },
              address: { type: 'string', maxLength: 256, description: 'Beneficiary address.' },
              name: { type: 'string', maxLength: 128, description: 'Beneficiary full name.' },
              paymentMethod: { type: 'string', maxLength: 32, description: 'Payment method alias or name returned by list_payment_methods.' },
              metadata: { type: 'object', additionalProperties: true, description: 'Optional provider-specific fields.' },
            },
          },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_payment_instructions',
      description:
        'Fetch the account and reference details the customer must use to fund a transfer that exists in DRAFT or AWAITING_PAYMENT. Call only after create_transfer succeeds. The result is instructions, not proof of payment. The customer identifier is added automatically.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['direction', 'method', 'transfer_reference'],
        properties: {
          direction: {
            type: 'string',
            enum: ['GHS_XOF', 'XOF_GHS'],
            description: 'Direction of the created transfer.',
          },
          method: {
            type: 'string',
            maxLength: 128,
            description: 'Payment method alias or name used for the transfer.',
          },
          transfer_reference: {
            type: 'string',
            maxLength: 64,
            description: 'Reference returned by create_transfer.',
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

const LIMITS = {
  senderName: 128,
  senderMobile: 32,
  senderAddress: 256,
  accountNumber: 64,
  beneficiaryAddress: 256,
  beneficiaryName: 128,
  paymentMethod: 32,
  identifier: 128,
  method: 128,
  transferReference: 64,
} as const;

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function normalizeDirection(value: unknown): 'GHS_XOF' | 'XOF_GHS' | '' {
  switch (asString(value).toUpperCase()) {
    case 'GHS_XOF':
    case 'GHS_TO_XOF':
    case 'GH_TO_CI':
      return 'GHS_XOF';
    case 'XOF_GHS':
    case 'XOF_TO_GHS':
    case 'CI_TO_GH':
      return 'XOF_GHS';
    default:
      return '';
  }
}

function trustedIdentifier(ctx: ToolExecutorContext): string {
  const identifier = ctx.identifier.trim();
  if (!identifier) throw new Error('customer identifier unavailable');
  if (identifier.length > LIMITS.identifier) throw new Error('customer identifier is invalid');
  return identifier;
}

function assertMax(value: string, max: number, field: string): void {
  if (value.length > max) throw new Error(`${field} exceeds ${max} characters`);
}

function positiveAmount(value: unknown): string {
  const amount = asString(value);
  const parsed = Number(amount);
  if (!AMOUNT_PATTERN.test(amount) || !Number.isFinite(parsed) || parsed <= 0) {
    throw new Error('amount must be a positive decimal string');
  }
  return amount;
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
    args = asObject(decoded);
  } catch {
    throw new Error(`invalid JSON arguments for ${name}`);
  }

  if (name === 'get_exchange_rate') {
    const base = asString(args.base).toUpperCase();
    const quote = asString(args.quote).toUpperCase();
    if (!((base === 'GHS' && quote === 'XOF') || (base === 'XOF' && quote === 'GHS'))) {
      throw new Error('unsupported currency pair; use GHS/XOF or XOF/GHS');
    }
    return callMcpTool(ctx.fetch, ctx.mcp, name, { base, quote });
  }

  if (name === 'list_payment_methods') {
    const currency = asString(args.currency).toUpperCase();
    if (currency && currency !== 'GHS' && currency !== 'XOF') {
      throw new Error('unsupported currency; use GHS or XOF');
    }
    const direction = asString(args.direction).toUpperCase();
    if (direction && direction !== 'GHS_XOF' && direction !== 'XOF_GHS') {
      throw new Error('unsupported direction; use GHS_XOF or XOF_GHS');
    }
    const payload: Record<string, unknown> = {};
    if (currency) payload.currency = currency;
    if (direction) payload.direction = direction;
    return callMcpTool(ctx.fetch, ctx.mcp, name, payload);
  }

  if (name === 'create_quote') {
    const amount = positiveAmount(args.amount);
    const source = asString(args.source_currency).toUpperCase();
    const destination = asString(args.destination_currency).toUpperCase();
    if (!((source === 'GHS' && destination === 'XOF') || (source === 'XOF' && destination === 'GHS'))) {
      throw new Error('unsupported currency pair; use GHS/XOF or XOF/GHS');
    }
    return callMcpTool(ctx.fetch, ctx.mcp, name, {
      amount,
      source_currency: source,
      destination_currency: destination,
      identifier: trustedIdentifier(ctx),
    });
  }

  if (name === 'create_transfer') {
    const amount = positiveAmount(args.amount);
    const direction = normalizeDirection(args.direction);
    if (!direction) throw new Error('unsupported transfer direction; use GHS_XOF or XOF_GHS');
    if (args.confirmed !== true) throw new Error('explicit customer confirmation is required');

    const sender = asObject(args.sender);
    const beneficiary = asObject(args.beneficiary);
    const senderName = asString(sender.name);
    const accountNumber = asString(beneficiary.accountNumber);
    const address = asString(beneficiary.address);
    const beneficiaryName = asString(beneficiary.name);
    const paymentMethod = asString(beneficiary.paymentMethod);
    if (!senderName || !accountNumber || !address || !beneficiaryName || !paymentMethod) {
      throw new Error('sender name and all beneficiary details are required');
    }
    assertMax(senderName, LIMITS.senderName, 'sender.name');
    assertMax(accountNumber, LIMITS.accountNumber, 'beneficiary.accountNumber');
    assertMax(address, LIMITS.beneficiaryAddress, 'beneficiary.address');
    assertMax(beneficiaryName, LIMITS.beneficiaryName, 'beneficiary.name');
    assertMax(paymentMethod, LIMITS.paymentMethod, 'beneficiary.paymentMethod');

    const senderPayload: Record<string, unknown> = { name: senderName };
    const senderMobile = asString(sender.mobileNumber);
    if (senderMobile) {
      assertMax(senderMobile, LIMITS.senderMobile, 'sender.mobileNumber');
      senderPayload.mobileNumber = senderMobile;
    }
    const senderAddress = asString(sender.address);
    if (senderAddress) {
      assertMax(senderAddress, LIMITS.senderAddress, 'sender.address');
      senderPayload.address = senderAddress;
    }

    const beneficiaryPayload: Record<string, unknown> = {
      accountNumber,
      address,
      name: beneficiaryName,
      paymentMethod,
    };
    const metadata = beneficiary.metadata;
    if (metadata && typeof metadata === 'object' && !Array.isArray(metadata)) {
      beneficiaryPayload.metadata = metadata;
    }

    return callMcpTool(ctx.fetch, ctx.mcp, name, {
      amount,
      direction,
      identifier: trustedIdentifier(ctx),
      confirmed: true,
      sender: senderPayload,
      beneficiary: beneficiaryPayload,
    });
  }

  if (name === 'get_payment_instructions') {
    const direction = normalizeDirection(args.direction);
    if (!direction) throw new Error('unsupported transfer direction; use GHS_XOF or XOF_GHS');
    const method = asString(args.method);
    const transferReference = asString(args.transfer_reference);
    if (!method || !transferReference) {
      throw new Error('method and transfer_reference are required');
    }
    assertMax(method, LIMITS.method, 'method');
    assertMax(transferReference, LIMITS.transferReference, 'transfer_reference');
    return callMcpTool(ctx.fetch, ctx.mcp, name, {
      direction,
      method,
      identifier: trustedIdentifier(ctx),
      transfer_reference: transferReference,
    });
  }

  throw new Error(`unknown tool ${name}`);
}

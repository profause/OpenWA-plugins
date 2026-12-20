import type { IPlugin, PluginContext, HookContext, HookResult, IncomingMessage } from '../types/openwa';
import type { ChatCompletionConfig, ChatMessage } from './api-client.ts';
import { runChatTurn } from './chat-turn.ts';
import { isBroadcastJid } from './jid.ts';
import { mdToWhatsApp } from './md-to-wa.ts';
import { ChatHistory } from './history.ts';
import { executeToolCall, KUPAPAY_TOOLS } from './tools.ts';
import type { McpConfig } from './mcp-client.ts';

declare const __PLUGIN_VERSION__: string;
const PLUGIN_VERSION = typeof __PLUGIN_VERSION__ !== 'undefined' ? __PLUGIN_VERSION__ : '0.0.0-dev';

export interface ResponderConfig extends ChatCompletionConfig {
  maxOutputTokens: number;
  timeoutMs: number;
  maxInputChars: number;
  maxRepliesPerChatPerHour: number;
  maxRepliesPerSessionPerHour: number;
  respondInGroups: boolean;
  /** KupaPay MCP endpoint. Empty disables tool calling. */
  mcpUrl: string;
  /** Bearer token for the MCP endpoint. Empty disables tool calling. */
  mcpApiKey: string;
  /** Prior user+assistant messages replayed per chat. 0 keeps the old single-turn behavior. */
  maxHistoryMessages: number;
  /** Idle time after which a chat's history is dropped. */
  historyTtlMinutes: number;
  /** Tool-calling rounds before the model must answer in text. */
  maxToolRounds: number;
}

// Plain http is accepted only for a model on the gateway's own machine. Anywhere else it would carry the
// API key and every contact's message in clear text. `URL.hostname` keeps the brackets on IPv6.
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

// Hard bounds on the in-memory history, independent of any per-session override.
const HISTORY_HARD_MAX_MESSAGES = 50;
const HISTORY_HARD_TTL_MS = 7 * 24 * 60 * 60_000;
const HISTORY_MAX_CHATS = 500;

// A whole number of at least 1, else the fallback. The host never enforces a configSchema bound.
function atLeastOne(raw: unknown, fallback: number): number {
  const n = Math.floor(Number(raw));
  return Number.isFinite(n) && n >= 1 ? n : fallback;
}

// A whole number clamped to [min, max]. `undefined`, `null` and a blank string mean "use the default"
// (the config API stores a cleared field as ""), not zero.
function intOption(raw: unknown, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '')) return fallback;
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function validateHttpUrl(raw: string, field: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`ai-responder: ${field} must be a valid URL`);
  }
  const loopbackHttp = url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname);
  if ((url.protocol !== 'https:' && !loopbackHttp) || url.username || url.password || url.search || url.hash) {
    throw new Error(
      `ai-responder: ${field} must be an https URL without embedded credentials, query string or fragment (http only for localhost, 127.0.0.1 or [::1])`,
    );
  }
  return url;
}

export function parseConfig(raw: Record<string, unknown>): ResponderConfig {
  // No code-side default for apiBaseUrl: the host admits the provider's host from the RAW config value,
  // so a default here would enable the plugin while every call is refused at the net gate. The manifest
  // default is seeded into the stored config, which is what the gate reads.
  const apiBaseUrl = String(raw.apiBaseUrl ?? '').trim();
  if (!apiBaseUrl) throw new Error('ai-responder: apiBaseUrl is required');
  validateHttpUrl(apiBaseUrl, 'apiBaseUrl');

  const apiKey = String(raw.apiKey ?? '').trim();
  if (!apiKey) throw new Error('ai-responder: apiKey is required');
  const model = String(raw.model ?? 'gpt-4o-mini').trim();
  if (!model) throw new Error('ai-responder: model is required');

  // Tools are optional. Both halves must be present; a stale URL with no key simply leaves them off.
  const mcpUrl = String(raw.mcpUrl ?? '').trim();
  if (mcpUrl) validateHttpUrl(mcpUrl, 'mcpUrl');
  const mcpApiKey = String(raw.mcpApiKey ?? '').trim();

  return {
    apiBaseUrl,
    apiKey,
    model,
    systemPrompt: typeof raw.systemPrompt === 'string' ? raw.systemPrompt : undefined,
    maxOutputTokens: atLeastOne(raw.maxOutputTokens, 500),
    // Kept below the host's 30 s per-capability ceiling, so a slow provider surfaces as a fetch timeout
    // rather than a capability timeout. A blank value (the config API stores "" verbatim) reads as unset,
    // not as 0, which would clamp to one second and time out nearly every call.
    timeoutMs: Math.min(25000, Math.max(1000, atLeastOne(raw.timeoutMs, 15000))),
    maxInputChars: atLeastOne(raw.maxInputChars, 2000),
    maxRepliesPerChatPerHour: atLeastOne(raw.maxRepliesPerChatPerHour, 20),
    maxRepliesPerSessionPerHour: atLeastOne(raw.maxRepliesPerSessionPerHour, 200),
    respondInGroups: raw.respondInGroups === true,
    mcpUrl,
    mcpApiKey,
    maxHistoryMessages: intOption(raw.maxHistoryMessages, 12, 0, HISTORY_HARD_MAX_MESSAGES),
    historyTtlMinutes: intOption(raw.historyTtlMinutes, 360, 1, Math.floor(HISTORY_HARD_TTL_MS / 60_000)),
    maxToolRounds: intOption(raw.maxToolRounds, 4, 1, 8),
  };
}

// Responder band, last: this plugin answers anything, so it runs after every more specific responder and
// after the after-hours away message (95), and only sees what none of them claimed.
const HOOK_PRIORITY = 97;

// A message sent longer ago than this is never answered. From OpenWA 0.23.6 a Baileys session delivers,
// after it reconnects, what WhatsApp queued while it was disconnected, each message with its original send
// time. Five minutes is far above clock skew between WhatsApp and the gateway and matches the host's own
// auto-reply age limit.
const LATE_AFTER_MS = 5 * 60_000;

// Recently claimed message ids remembered per session, so a redelivery is not answered twice. From 0.23.6
// the host drops most re-deliveries itself; this only has to cover a short burst.
const SEEN_PER_SESSION = 500;

const HOUR_MS = 60 * 60_000;

// Provider calls open at once. The host allows 16 concurrent `net.fetch` calls across every plugin and
// refuses the next one, and a model call can hold its slot for the whole timeout, so an unbounded burst
// would starve the other plugins' requests and fail its own excess calls after claiming them.
const MAX_IN_FLIGHT = 8;

// Cut to `max` UTF-16 code units without leaving half of a surrogate pair at the end.
function truncate(s: string, max: number): string {
  const cut = s.slice(0, max);
  return /[\ud800-\udbff]$/.test(cut) ? cut.slice(0, -1) : cut;
}

// A stable per-chat key for the provider's optional server-side session feature. It must not be the
// message id: a new id every turn would reset the session and reproduce the menu loop this fixes.
function providerSessionKey(chatId: string): string {
  return `kupapay-user-${chatId.replace(/[^\w@.:-]/g, '_')}`;
}

// Meta's wa_id is the phone digits; OpenWA hands us a JID. Normalise phone JIDs to the same shape so
// the quote identifier matches what the Core API already receives from the Meta-based bot. Keep a
// privacy id (@lid) whole: it has no phone mapping at hook time.
function senderIdentifier(jid: string): string {
  const value = jid.trim();
  const at = value.lastIndexOf('@');
  if (at < 0) return value;
  const domain = value.slice(at + 1).toLowerCase();
  const local = value.slice(0, at).split(':')[0];
  if ((domain === 'c.us' || domain === 's.whatsapp.net') && /^\d+$/.test(local)) return local;
  return value;
}

export default class AIResponder implements IPlugin {
  // Held for healthCheck(), which the host calls with no context of its own.
  private ctx: PluginContext | null = null;
  // Rate limits, counted per clock hour and kept in memory only, so a restart or re-enable starts a fresh
  // window. All of it is dropped when the hour turns, which also keeps the maps bounded.
  private hour = -1;
  private readonly perChat = new Map<string, number>();
  private readonly perSession = new Map<string, number>();
  private readonly warned = new Set<string>();
  private inFlight = 0;
  /** sessionId -> recently claimed message ids, oldest first. */
  private readonly seen = new Map<string, Set<string>>();
  /** sessionId:chatId -> recent user/assistant turns. Never persisted and never financial state. */
  private readonly history = new ChatHistory({
    maxMessages: HISTORY_HARD_MAX_MESSAGES,
    ttlMs: HISTORY_HARD_TTL_MS,
    maxChats: HISTORY_MAX_CHATS,
  });
  /** sessionId + chatId -> tail of that chat's in-flight chain, so turns are applied in order. */
  private readonly chatQueues = new Map<string, Promise<void>>();

  private runInOrder(key: string, task: () => Promise<void>): void {
    const previous = this.chatQueues.get(key) ?? Promise.resolve();
    const next = previous.then(task, task);
    this.chatQueues.set(key, next);
    void next
      .catch(() => {
        // The task logs its own failure; this only keeps the chain alive for the next message.
      })
      .finally(() => {
        if (this.chatQueues.get(key) === next) this.chatQueues.delete(key);
      });
  }

  async onEnable(ctx: PluginContext): Promise<void> {
    this.ctx = ctx;
    const cfg = parseConfig(ctx.config); // fail fast: a bad base config aborts enable
    ctx.registerHook('message:received', (hook: HookContext) => this.onMessage(ctx, hook), HOOK_PRIORITY);
    ctx.logger.log(`ai-responded-v2 v${PLUGIN_VERSION} enabled with model ${cfg.model}`);
  }

  async onConfigChange(ctx: PluginContext): Promise<void> {
    parseConfig(ctx.config); // re-validate on change (fail-fast feedback in the dashboard)
  }

  /** Reports on the BASE config: outside a hook the host resolves no per-session slice. */
  async healthCheck(): Promise<{ healthy: boolean; message?: string }> {
    if (!this.ctx) return { healthy: false, message: 'ai-responded-v2: not enabled' };
    try {
      return { healthy: true, message: `ai-responded-v2 v${PLUGIN_VERSION}: ${parseConfig(this.ctx.config).model}` };
    } catch (e) {
      return { healthy: false, message: e instanceof Error ? e.message : String(e) };
    }
  }

  // Synchronous: decides whether the message is this plugin's and floats the provider call, which can
  // take far longer than the host's 5 s hook budget. Every early exit means "not mine".
  private onMessage(ctx: PluginContext, hook: HookContext): HookResult {
    const pass = { continue: true };
    if (hook.source !== 'Engine' || !hook.sessionId) return pass;
    const m = (hook.data ?? {}) as Partial<IncomingMessage>;
    if (m.fromMe || m.isForwarded || typeof m.body !== 'string' || !m.body.trim() || !m.chatId || !m.id || !m.from) return pass;
    // A contact card carries its vCard in the body, a poll its question, and from 0.23.5 a Baileys order
    // its note and a product card its title: text nobody typed at this bot, and a vCard would send a
    // contact's details to the provider. 'unknown' stays admitted, since business button and list
    // replies land there on whatsapp-web.js, and 'text' is not allowlisted, since media captions arrive
    // under their own media type.
    if (m.type === 'contact' || m.type === 'poll' || m.type === 'order' || m.type === 'product') return pass;
    // On whatsapp-web.js a shared location's body is its base64 map thumbnail (Baileys leaves it empty), so
    // it would reach the provider as a block of image data and draw a meaningless answer.
    if (m.type === 'location') return pass;

    // Re-parse per event so a per-session config override (resolved by the host for this hook fire) is
    // honored; a snapshot cached at enable would only ever see the base config.
    let cfg: ResponderConfig;
    try {
      cfg = parseConfig(ctx.config);
    } catch (e) {
      ctx.logger.warn(`ai-responder: skipping message, config invalid: ${e instanceof Error ? e.message : String(e)}`);
      return pass;
    }

    // An authorless group message cannot be attributed to a participant, so it is never answered.
    if (m.isGroup && (!cfg.respondInGroups || !m.author)) return pass;
    // `isGroup` cannot see a WhatsApp Channel: a `@newsletter` post arrives as a non-group chat, and a
    // reply would go to a chat this account can never post in. Broadcast lists are the same shape.
    if (isBroadcastJid(m.chatId)) return pass;
    // `timestamp` is unix seconds; a missing, zero, negative or unrepresentable one counts as sent now.
    const sent = new Date((m.timestamp ?? 0) * 1000);
    if (sent.getTime() > 0 && Date.now() - sent.getTime() > LATE_AFTER_MS) return pass;

    const sessionId = hook.sessionId;
    let seen = this.seen.get(sessionId);
    if (!seen) this.seen.set(sessionId, (seen = new Set()));
    // A redelivery of a message this plugin already claimed is still its own: claim it again, do nothing.
    if (seen.has(m.id)) return { continue: false };
    if (!this.withinLimits(ctx, cfg, sessionId, m.chatId)) return pass;
    seen.add(m.id);
    if (seen.size > SEEN_PER_SESSION) seen.delete(seen.values().next().value as string);

    const { chatId, id, body } = m;
    // In a group `from` is the group, so the sender is `author`; in a 1:1 chat it is `from`.
    const sender = m.isGroup && m.author ? m.author : m.from;
    const identifier = senderIdentifier(sender);
    const chatKey = `${sessionId}\u0000${chatId}`;
    this.inFlight++;
    this.runInOrder(chatKey, () =>
      this.answer(ctx, cfg, sessionId, chatId, id, body, identifier)
        .catch(e => ctx.logger.error(`ai-responder: reply to ${id} failed`, e))
        .finally(() => this.inFlight--),
    );
    // Claimed before the outcome is known. A provider failure is logged and ends in silence rather than
    // in another plugin answering a message that was meant for this one.
    return { continue: false };
  }

  // Per-chat and per-session hourly limits, and the cap on open provider calls. Every claimed message
  // counts, answered or not: the provider call is what costs, and a timed-out call may still be billed. A
  // message over a limit is not claimed.
  private withinLimits(ctx: PluginContext, cfg: ResponderConfig, sessionId: string, chatId: string): boolean {
    const hour = Math.floor(Date.now() / HOUR_MS);
    if (hour !== this.hour) {
      this.hour = hour;
      this.perChat.clear();
      this.perSession.clear();
      this.warned.clear();
    }
    if (this.inFlight >= MAX_IN_FLIGHT) {
      if (!this.warned.has('busy')) {
        this.warned.add('busy');
        ctx.logger.warn(`ai-responder: ${MAX_IN_FLIGHT} provider calls already open, leaving new messages unanswered`);
      }
      return false;
    }
    const chatKey = `${sessionId}:${chatId}`;
    const chat = this.perChat.get(chatKey) ?? 0;
    const session = this.perSession.get(sessionId) ?? 0;
    if (chat >= cfg.maxRepliesPerChatPerHour || session >= cfg.maxRepliesPerSessionPerHour) {
      // Once per chat for its own limit, once per session for the session cap: keyed per chat, a session
      // over its cap would log a line for every new chat that writes in, and keep one set entry for each.
      const perChat = chat >= cfg.maxRepliesPerChatPerHour;
      const warnKey = perChat ? `chat ${chatKey}` : `session ${sessionId}`;
      if (!this.warned.has(warnKey)) {
        this.warned.add(warnKey);
        ctx.logger.warn(
          perChat
            ? `ai-responder: per-chat hourly limit reached, not answering ${chatId} until the hour turns`
            : `ai-responder: per-session hourly limit reached, not answering on ${sessionId} until the hour turns`,
        );
      }
      return false;
    }
    this.perChat.set(chatKey, chat + 1);
    this.perSession.set(sessionId, session + 1);
    return true;
  }

  // Multi-turn within the configured history window, with a bounded tool-call loop. Only this message is
  // replayed fresh; earlier turns come from the in-memory history.
  private async answer(
    ctx: PluginContext,
    cfg: ResponderConfig,
    sessionId: string,
    chatId: string,
    messageId: string,
    body: string,
    identifier: string,
  ): Promise<void> {
    const key = `${sessionId}\u0000${chatId}`;
    const input = truncate(body.trim(), cfg.maxInputChars);

    const messages: ChatMessage[] = [];
    if (cfg.systemPrompt && cfg.systemPrompt.trim()) {
      messages.push({ role: 'system', content: cfg.systemPrompt.trim() });
    }
    messages.push(...this.history.get(key, cfg.maxHistoryMessages, cfg.historyTtlMinutes * 60_000));
    messages.push({ role: 'user', content: input });

    const fetchFn = ctx.net.fetch.bind(ctx.net);
    const tools = cfg.mcpUrl && cfg.mcpApiKey ? KUPAPAY_TOOLS : [];
    const mcp: McpConfig = { url: cfg.mcpUrl, apiKey: cfg.mcpApiKey, timeoutMs: cfg.timeoutMs };

    const text = await runChatTurn({
      fetch: fetchFn,
      config: cfg,
      messages,
      tools,
      execute: call => executeToolCall(call, { fetch: fetchFn, mcp, identifier }),
      onToolError: (toolName, error) =>
        ctx.logger.error(`ai-responder: tool ${toolName} failed`, error instanceof Error ? error : new Error(String(error))),
      sessionKey: providerSessionKey(chatId),
      maxToolRounds: cfg.maxToolRounds,
    });

    const formatted = mdToWhatsApp(text.trim()).trim();
    if (!formatted) throw new Error('AI API returned an empty reply after formatting');
    await ctx.messages.reply(sessionId, chatId, messageId, formatted);

    // Store what the customer actually saw, not the raw provider text. A failed send never reaches here,
    // so a phantom assistant turn cannot enter the history.
    this.history.appendTurn(key, input, truncate(formatted, cfg.maxInputChars));
  }
}

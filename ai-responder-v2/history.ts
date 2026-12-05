import type { ChatMessage } from './api-client.ts';

export interface ChatHistoryOptions {
  /** Hard cap on messages kept per chat, whatever the per-session config asks for. */
  maxMessages: number;
  /** Hard cap on idle time before a chat is dropped. */
  ttlMs: number;
  /** Maximum chats kept in memory; the least recently used chat is evicted first. */
  maxChats: number;
}

interface HistoryEntry {
  messages: ChatMessage[];
  touchedAt: number;
}

/**
 * In-memory, per-chat conversation history. It is deliberately small and disposable: the plugin
 * declares no storage, so history is lost on restart and is never used as financial state.
 *
 * The constructor options are hard bounds. `get` takes the resolved per-session limit and TTL, so
 * a per-session config override is honored without letting one chat grow unbounded.
 */
export class ChatHistory {
  private readonly chats = new Map<string, HistoryEntry>();

  constructor(private readonly options: ChatHistoryOptions) {}

  get(key: string, limit: number, ttlMs: number): ChatMessage[] {
    const effective = Math.min(limit, this.options.maxMessages);
    if (effective <= 0) return [];
    const entry = this.chats.get(key);
    if (!entry) return [];
    const maxIdle = Math.min(ttlMs, this.options.ttlMs);
    if (maxIdle > 0 && Date.now() - entry.touchedAt > maxIdle) {
      this.chats.delete(key);
      return [];
    }
    return entry.messages.slice(-effective);
  }

  /** Stores one completed turn. A failed turn is not stored, so it cannot poison later prompts. */
  appendTurn(key: string, user: string, assistant: string): void {
    const max = this.options.maxMessages;
    if (max <= 0) return;

    const existing = this.chats.get(key)?.messages ?? [];
    let next: ChatMessage[] = [
      ...existing,
      { role: 'user', content: user },
      { role: 'assistant', content: assistant },
    ];
    next = next.slice(-max);
    // Keep the window starting on a user message; an orphan assistant turn reads as context loss.
    if (next.length % 2 === 1) next = next.slice(1);

    this.chats.set(key, { messages: next, touchedAt: Date.now() });
    this.evictIfNeeded();
  }

  clear(key: string): void {
    this.chats.delete(key);
  }

  get size(): number {
    return this.chats.size;
  }

  private evictIfNeeded(): void {
    const max = this.options.maxChats;
    if (max <= 0 || this.chats.size <= max) return;

    let oldestKey: string | undefined;
    let oldest = Number.POSITIVE_INFINITY;
    for (const [key, entry] of this.chats) {
      if (entry.touchedAt < oldest) {
        oldest = entry.touchedAt;
        oldestKey = key;
      }
    }
    if (oldestKey !== undefined) this.chats.delete(oldestKey);
  }
}

import type { InputAdapter, InputEnvelope } from './contracts.js';

export interface ConversationHistoryReader {
  readHistory(conversationId: string, limit?: number): Promise<unknown[]>;
}

export class JsonInputAdapter implements InputAdapter {
  constructor(readonly id: string) {}

  normalize(input: unknown): InputEnvelope {
    if (!input || typeof input !== 'object') throw new Error(`${this.id} input must be an object`);
    const value = input as Record<string, unknown>;
    const conversationId = String(value.conversationId ?? value.chatId ?? '');
    const actorId = String(value.actorId ?? value.userId ?? '');
    if (!conversationId || !actorId) throw new Error(`${this.id} input requires conversationId and actorId`);
    return {
      source: this.id,
      conversationId,
      actorId,
      text: typeof value.text === 'string' ? value.text : undefined,
      structuredIntent: value.structuredIntent ?? value.intent,
      attachments: Array.isArray(value.attachments) ? value.attachments as InputEnvelope['attachments'] : undefined,
      replyTarget: value.replyTarget && typeof value.replyTarget === 'object' ? value.replyTarget as Record<string, unknown> : undefined,
      capabilities: Array.isArray(value.capabilities) ? value.capabilities.map(String) : undefined,
    };
  }
}

export class InputRouter {
  private readonly adapters = new Map<string, InputAdapter>();

  register(adapter: InputAdapter): void {
    this.adapters.set(adapter.id, adapter);
  }

  normalize(source: string, input: unknown): InputEnvelope {
    const adapter = this.adapters.get(source);
    if (!adapter) throw new Error(`input adapter not registered: ${source}`);
    return adapter.normalize(input);
  }
}

export const larkInput = new JsonInputAdapter('lark');
export const telegramInput = new JsonInputAdapter('telegram');
export const fishIntentInput = new JsonInputAdapter('fish_audio');
export const cliInput = new JsonInputAdapter('cli');


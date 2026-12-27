import type { InputEnvelope } from './contracts.js';
import { RuntimeHttpClient } from './http-client.js';

export interface LarkMessageEvent {
  event?: {
    message?: { message_id?: string; chat_id?: string; chat_type?: string; content?: string; message_type?: string };
    sender?: { sender_id?: { open_id?: string; union_id?: string; user_id?: string }; sender_type?: string };
  };
  header?: { event_id?: string; event_type?: string };
}

export interface LarkHistoryReader {
  readHistory(chatId: string, limit?: number): Promise<unknown[]>;
}

export interface LarkReplySink {
  reply(target: { messageId?: string; chatId: string }, text: string): Promise<void>;
}

/** Lark is an input/output adapter. It has no knowledge of session storage,
 * provider processes or bot registry state. */
export class LarkRuntimeAdapter {
  constructor(
    private readonly runtime: RuntimeHttpClient,
    private readonly replies?: LarkReplySink,
    private readonly history?: LarkHistoryReader,
  ) {}

  normalize(event: LarkMessageEvent): InputEnvelope {
    const message = event.event?.message;
    const sender = event.event?.sender?.sender_id;
    if (!message?.chat_id || !sender?.open_id) throw new Error('Lark event is missing chat or sender identity');
    let text: string | undefined;
    if (message.content) {
      try {
        const parsed = JSON.parse(message.content) as { text?: string };
        text = parsed.text ?? message.content;
      } catch {
        text = message.content;
      }
    }
    return {
      source: 'lark',
      conversationId: message.chat_id,
      actorId: sender.open_id,
      text,
      replyTarget: { messageId: message.message_id, chatId: message.chat_id, chatType: message.chat_type },
      capabilities: ['lark.reply', 'lark.history.read'],
    };
  }

  async handleMessage(event: LarkMessageEvent): Promise<{ managerSessionId: string; wake: unknown }> {
    const envelope = this.normalize(event);
    return this.runtime.input(envelope);
  }

  async readHistory(chatId: string, limit = 50): Promise<unknown[]> {
    if (!this.history) throw new Error('Lark history reader is not configured');
    return this.history.readHistory(chatId, limit);
  }

  async reply(target: { messageId?: string; chatId: string }, text: string): Promise<void> {
    if (!this.replies) throw new Error('Lark reply sink is not configured');
    return this.replies.reply(target, text);
  }
}

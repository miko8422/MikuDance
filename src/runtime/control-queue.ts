import type { ControlMessage } from './contracts.js';
import type { RuntimeStore } from './event-store.js';
import { newId } from './contracts.js';

export interface ControlSink {
  apply(message: ControlMessage): Promise<void>;
}

/**
 * In-memory delivery queue backed by the runtime event log. A queued message
 * never requires an active model turn and can be drained when a provider marks
 * a safe boundary. The event log makes the request auditable and idempotent.
 */
export class ControlQueue {
  private readonly pending = new Map<string, ControlMessage[]>();
  private readonly seen = new Set<string>();

  constructor(private readonly store: RuntimeStore) {}

  enqueue(input: Omit<ControlMessage, 'id' | 'createdAt'>): ControlMessage {
    if (this.seen.has(input.idempotencyKey)) {
      const existing = this.pending.get(input.sessionId)?.find(item => item.idempotencyKey === input.idempotencyKey);
      if (existing) return existing;
    }
    const message: ControlMessage = { ...input, id: newId('ctl'), createdAt: Date.now() };
    const queue = this.pending.get(input.sessionId) ?? [];
    queue.push(message);
    this.pending.set(input.sessionId, queue);
    this.seen.add(input.idempotencyKey);
    this.store.appendEvent({
      type: 'session.control_queued',
      sessionId: input.sessionId,
      actor: input.requestedBy,
      payload: message,
    });
    return message;
  }

  peek(sessionId: string): ControlMessage[] {
    return [...(this.pending.get(sessionId) ?? [])];
  }

  async drain(sessionId: string, sink: ControlSink, actor = 'runtime'): Promise<ControlMessage[]> {
    const queue = this.pending.get(sessionId) ?? [];
    const applied: ControlMessage[] = [];
    while (queue.length > 0) {
      const message = queue.shift()!;
      await sink.apply(message);
      applied.push(message);
      this.store.appendEvent({
        type: 'session.control_applied',
        sessionId,
        actor,
        payload: message,
      });
    }
    if (queue.length === 0) this.pending.delete(sessionId);
    return applied;
  }
}


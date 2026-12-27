import type { RuntimeStore } from './event-store.js';
import { newId, type WakeReason, type WakeRequest } from './contracts.js';

export type WakeHandler = (request: WakeRequest) => Promise<void>;

export interface ScheduleWakeInput {
  sessionId: string;
  reason: WakeReason;
  wakeAt?: number;
  payload?: Record<string, unknown>;
}

/**
 * Durable, event-driven wake scheduler. The supervisor may tick frequently,
 * but the Manager model is called only for claimed wake requests.
 */
export class WakeScheduler {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running = false;

  constructor(private readonly store: RuntimeStore, private readonly handler: WakeHandler) {}

  schedule(input: ScheduleWakeInput): WakeRequest {
    const request: WakeRequest = {
      id: newId('wake'),
      sessionId: input.sessionId,
      reason: input.reason,
      wakeAt: input.wakeAt ?? Date.now(),
      payload: input.payload,
      status: 'pending',
      attempts: 0,
      createdAt: Date.now(),
    };
    this.store.enqueueWake(request);
    this.store.appendEvent({
      type: 'wake.requested',
      sessionId: request.sessionId,
      actor: 'scheduler',
      payload: request,
    });
    this.arm();
    return request;
  }

  async tick(now = Date.now()): Promise<number> {
    const wakes = this.store.claimDueWakes(now);
    const delivered = new Set<string>();
    for (const request of wakes) {
      const coalesceKey = `${request.sessionId}:${request.reason}`;
      if (delivered.has(coalesceKey)) {
        this.store.ackWake(request.id);
        continue;
      }
      delivered.add(coalesceKey);
      this.store.appendEvent({ type: 'wake.claimed', sessionId: request.sessionId, actor: 'scheduler', payload: request });
      try {
        await this.handler(request);
        this.store.ackWake(request.id);
        this.store.appendEvent({ type: 'wake.acked', sessionId: request.sessionId, actor: 'scheduler', payload: request });
      } catch (error) {
        this.store.failWake(request.id);
        this.store.appendEvent({
          type: 'wake.failed',
          sessionId: request.sessionId,
          actor: 'scheduler',
          payload: { request, error: error instanceof Error ? error.message : String(error) },
        });
      }
    }
    return delivered.size;
  }

  start(intervalMs = 1000): void {
    if (this.running) return;
    this.running = true;
    const loop = async () => {
      if (!this.running) return;
      await this.tick();
      this.timer = setTimeout(loop, intervalMs);
    };
    void loop();
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private arm(): void {
    if (!this.running) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.tick(), 0);
  }
}


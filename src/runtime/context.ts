import type {
  HandoffPacket,
  SessionRecord,
  ControlMessage,
} from './contracts.js';
import { newId } from './contracts.js';
import type { RuntimeStore } from './event-store.js';

export interface ContextInput {
  protocol: string;
  objective: string;
  activeWorkers: string[];
  pendingControls: ControlMessage[];
  handoff?: HandoffPacket;
  recentMessages: string[];
  eventDeltas: string[];
  memory: string[];
}

export interface ContextPacket {
  text: string;
  estimatedTokens: number;
  omittedSections: string[];
}

function clip(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 1))}…`;
}

/**
 * Packs context in a predictable priority order. A sliding recent window is
 * used inside an epoch, while handoff and archive references carry state over
 * epoch boundaries. The budget is deliberately explicit per provider profile.
 */
export class ContextBuilder {
  build(input: ContextInput, maxInputTokens: number): ContextPacket {
    if (!Number.isFinite(maxInputTokens) || maxInputTokens < 256) throw new Error('context budget must be at least 256 tokens');
    const budgetChars = Math.floor(maxInputTokens * 4);
    const sections: Array<[string, string]> = [
      ['protocol', input.protocol],
      ['objective', input.objective],
      ['handoff', input.handoff ? JSON.stringify(input.handoff) : ''],
      ['workers', input.activeWorkers.join('\n')],
      ['controls', input.pendingControls.map(control => `${control.mode}: ${control.payload}`).join('\n')],
      ['memory', input.memory.join('\n')],
      ['events', input.eventDeltas.join('\n')],
      ['recent', input.recentMessages.join('\n')],
    ];
    let remaining = budgetChars;
    const rendered: string[] = [];
    const omittedSections: string[] = [];
    for (const [name, value] of sections) {
      if (!value) continue;
      const block = `[${name}]\n${value}`;
      if (block.length <= remaining) {
        rendered.push(block);
        remaining -= block.length;
        continue;
      }
      if (name === 'recent' || name === 'events' || name === 'memory') {
        const clipped = clip(block, Math.max(0, remaining));
        if (clipped.length > 0) rendered.push(clipped);
      }
      omittedSections.push(name);
      remaining = 0;
    }
    const joined = rendered.join('\n\n');
    const text = joined.length <= budgetChars ? joined : joined.slice(0, budgetChars);
    return { text, estimatedTokens: Math.ceil(text.length / 4), omittedSections };
  }
}

export interface EpochCreateInput {
  session: SessionRecord;
  objective: string;
  commitments?: string[];
  constraints?: string[];
  activeWorkers?: Array<Pick<SessionRecord, 'id' | 'state' | 'title' | 'taskId'>>;
  pendingControls?: ControlMessage[];
  decisions?: string[];
  evidenceRefs?: string[];
}

/** Logical-session continuity across provider restarts, context compaction,
 * explicit /new, and runtime/model switches. */
export class EpochManager {
  constructor(private readonly store: RuntimeStore) {}

  create(input: EpochCreateInput, previousEpochId?: string): HandoffPacket {
    const epochId = newId('epoch');
    const packet: HandoffPacket = {
      logicalSessionId: input.session.id,
      epochId,
      previousEpochId,
      objective: input.objective,
      commitments: input.commitments ?? [],
      constraints: input.constraints ?? [],
      openQuestions: [],
      activeWorkers: input.activeWorkers ?? [],
      pendingControls: input.pendingControls ?? [],
      decisions: input.decisions ?? [],
      lastEventSequence: this.store.latestSequence(),
      evidenceRefs: input.evidenceRefs ?? [],
      createdAt: Date.now(),
    };
    this.store.saveHandoff(packet);
    this.store.appendEvent({
      type: 'epoch.created',
      sessionId: input.session.id,
      epochId,
      actor: 'runtime',
      payload: packet,
    });
    return packet;
  }

  rollover(input: EpochCreateInput, previousEpochId?: string): HandoffPacket {
    const packet = this.create(input, previousEpochId);
    this.store.appendEvent({
      type: 'epoch.handoff_written',
      sessionId: input.session.id,
      actor: 'runtime',
      payload: packet,
    });
    return packet;
  }
}


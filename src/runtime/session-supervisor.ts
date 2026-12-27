import type {
  ArchiveRecord,
  ControlMessage,
  ExecutionBackend,
  ExecutionHandle,
  SessionRecord,
  SessionSpec,
  SessionState,
} from './contracts.js';
import { newId } from './contracts.js';
import type { RuntimeStore } from './event-store.js';
import { ControlQueue } from './control-queue.js';

const terminalStates = new Set<SessionState>(['completed', 'failed', 'archived', 'closed']);

export class SessionSupervisor {
  readonly controls: ControlQueue;
  private readonly handles = new Map<string, ExecutionHandle>();

  constructor(private readonly store: RuntimeStore, private readonly backend: ExecutionBackend) {
    this.controls = new ControlQueue(store);
  }

  async create(spec: SessionSpec): Promise<SessionRecord> {
    const now = Date.now();
    const record: SessionRecord = { ...spec, state: 'starting', createdAt: spec.createdAt ?? now, lastActivityAt: now };
    this.store.upsertSession(record);
    this.store.appendEvent({ type: 'session.created', sessionId: spec.id, actor: 'runtime', payload: spec });
    try {
      const handle = await this.backend.create(spec);
      this.handles.set(spec.id, handle);
      record.terminalId = handle.terminalId;
      record.state = 'idle';
      record.lastActivityAt = Date.now();
      this.store.upsertSession(record);
      this.store.appendEvent({ type: 'session.state_changed', sessionId: spec.id, actor: 'runtime', payload: { state: 'idle' } });
      return record;
    } catch (error) {
      record.state = 'failed';
      record.lastActivityAt = Date.now();
      this.store.upsertSession(record);
      this.store.appendEvent({ type: 'session.error', sessionId: spec.id, actor: 'runtime', payload: { error: error instanceof Error ? error.message : String(error) } });
      throw error;
    }
  }

  get(sessionId: string): SessionRecord {
    const session = this.store.getSession(sessionId);
    if (!session) throw new Error(`session not found: ${sessionId}`);
    return session;
  }

  list(kind?: SessionRecord['kind']): SessionRecord[] {
    return this.store.listSessions(kind);
  }

  async observe(sessionId: string, actor = 'watcher'): Promise<string> {
    const session = this.get(sessionId);
    const handle = this.requireHandle(sessionId);
    const output = await this.backend.capture(handle);
    const now = Date.now();
    session.lastActivityAt = now;
    this.store.upsertSession(session);
    if (output) this.store.appendEvent({ type: 'session.output', sessionId, actor, payload: { output } });
    return output;
  }

  queueControl(input: Omit<ControlMessage, 'id' | 'createdAt'>): ControlMessage {
    return this.controls.enqueue(input);
  }

  async drainControls(sessionId: string): Promise<ControlMessage[]> {
    const handle = this.requireHandle(sessionId);
    return this.controls.drain(sessionId, {
      apply: async (message) => {
        const session = this.get(sessionId);
        if (message.mode === 'close') {
          await this.close(sessionId, message.requestedBy);
          return;
        }
        if (message.mode === 'interrupt') {
          await this.backend.send(handle, '\u0003');
        }
        await this.backend.send(handle, message.payload);
        session.state = 'working';
        session.lastActivityAt = Date.now();
        this.store.upsertSession(session);
        this.store.appendEvent({ type: 'session.input', sessionId, actor: message.requestedBy, payload: { mode: message.mode, payload: message.payload } });
      },
    });
  }

  async setState(sessionId: string, state: SessionState, actor = 'runtime'): Promise<SessionRecord> {
    const session = this.get(sessionId);
    session.state = state;
    session.lastActivityAt = Date.now();
    if (terminalStates.has(state) && !session.closedAt) session.closedAt = Date.now();
    this.store.upsertSession(session);
    this.store.appendEvent({ type: 'session.state_changed', sessionId, actor, payload: { state } });
    if (state === 'completed') this.store.appendEvent({ type: 'session.completed', sessionId, actor, payload: {} });
    return session;
  }

  async close(sessionId: string, actor = 'runtime'): Promise<SessionRecord> {
    const session = this.get(sessionId);
    const handle = this.handles.get(sessionId);
    if (handle) {
      await this.backend.close(handle);
      this.handles.delete(sessionId);
    }
    session.state = 'closed';
    session.closedAt = Date.now();
    session.lastActivityAt = session.closedAt;
    this.store.upsertSession(session);
    this.store.appendEvent({ type: 'session.closed', sessionId, actor, payload: {} });
    return session;
  }

  /** Replace the provider/backend process while preserving the logical session
   * identity. The caller must write a checkpoint or epoch handoff first. */
  async replaceProvider(sessionId: string, provider: SessionRecord['provider'], actor = 'runtime'): Promise<SessionRecord> {
    const session = this.get(sessionId);
    const oldHandle = this.handles.get(sessionId);
    if (oldHandle) {
      await this.backend.close(oldHandle);
      this.handles.delete(sessionId);
    }
    session.provider = provider;
    session.state = 'starting';
    session.lastActivityAt = Date.now();
    this.store.upsertSession(session);
    this.store.appendEvent({ type: 'session.state_changed', sessionId, actor, payload: { state: 'starting', provider } });
    try {
      const handle = await this.backend.create(session);
      this.handles.set(sessionId, handle);
      session.terminalId = handle.terminalId;
      session.state = 'idle';
      session.lastActivityAt = Date.now();
      this.store.upsertSession(session);
      this.store.appendEvent({ type: 'session.state_changed', sessionId, actor, payload: { state: 'idle', provider } });
      return session;
    } catch (error) {
      session.state = 'failed';
      this.store.upsertSession(session);
      this.store.appendEvent({ type: 'session.error', sessionId, actor, payload: { error: error instanceof Error ? error.message : String(error) } });
      throw error;
    }
  }

  archive(sessionId: string, input: Omit<ArchiveRecord, 'sessionId' | 'eventStart' | 'eventEnd' | 'startedAt' | 'finishedAt' | 'provider' | 'model'>): ArchiveRecord {
    const session = this.get(sessionId);
    const events = this.store.listEvents(sessionId, 0, 100_000);
    const record: ArchiveRecord = {
      sessionId,
      taskId: session.taskId,
      summary: input.summary,
      evidenceRefs: input.evidenceRefs,
      artifactRefs: input.artifactRefs,
      eventStart: events[0]?.sequence ?? 0,
      eventEnd: events.at(-1)?.sequence ?? 0,
      provider: session.provider.provider,
      model: session.provider.model,
      startedAt: session.createdAt ?? Date.now(),
      finishedAt: Date.now(),
      status: input.status,
    };
    session.state = 'archived';
    session.archivedAt = record.finishedAt;
    this.store.upsertSession(session);
    this.store.saveArchive(record);
    this.store.appendEvent({ type: 'session.archived', sessionId, actor: 'runtime', payload: record });
    return record;
  }

  private requireHandle(sessionId: string): ExecutionHandle {
    const handle = this.handles.get(sessionId);
    if (!handle) throw new Error(`session is not attached to a live backend: ${sessionId}`);
    return handle;
  }
}


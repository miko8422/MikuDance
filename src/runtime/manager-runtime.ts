import { join } from 'node:path';
import type {
  ProviderProfile,
  SessionRecord,
  SessionSpec,
  WakeRequest,
} from './contracts.js';
import { newId, type InputEnvelope } from './contracts.js';
import { EpochManager } from './context.js';
import type { RuntimeStore } from './event-store.js';
import { ProviderRegistry } from './providers.js';
import { SessionSupervisor } from './session-supervisor.js';
import { WakeScheduler } from './wake-scheduler.js';
import { IsolationManager } from './isolation.js';

export interface ManagerRuntimeOptions {
  defaultCwd: string;
  defaultProfile?: ProviderProfile;
  isolationRoot?: string;
  onWake?: (request: WakeRequest, context: { session: SessionRecord; events: ReturnType<RuntimeStore['listEvents']> }) => Promise<void>;
}

const DEFAULT_PROFILE: ProviderProfile = {
  provider: 'codex',
  model: 'default',
  toolsProfile: 'manager',
  mcpProfile: 'manager',
  skillsProfile: 'manager',
  contextBudget: 16_000,
};

/** ManagerBot system application. It is intentionally a thin policy layer on
 * top of the provider-neutral runtime kernel. */
export class ManagerRuntime {
  readonly epochs: EpochManager;
  readonly scheduler: WakeScheduler;
  readonly isolation: IsolationManager;

  constructor(
    readonly store: RuntimeStore,
    readonly supervisor: SessionSupervisor,
    private readonly options: ManagerRuntimeOptions,
  ) {
    this.epochs = new EpochManager(store);
    this.isolation = new IsolationManager(options.isolationRoot ?? join(options.defaultCwd, '.miku-runtime', 'sessions'));
    this.scheduler = new WakeScheduler(store, async request => {
      const session = store.getSession(request.sessionId);
      if (!session) throw new Error(`wake session not found: ${request.sessionId}`);
      const events = store.listEvents(session.id, 0, 1000);
      await options.onWake?.(request, { session, events });
    });
  }

  async createManager(overrides: Partial<SessionSpec> = {}): Promise<SessionRecord> {
    const now = Date.now();
    const spec: SessionSpec = {
      id: overrides.id ?? newId('manager'),
      kind: 'manager',
      title: overrides.title ?? 'ManagerBot',
      cwd: overrides.cwd ?? this.options.defaultCwd,
      provider: overrides.provider ?? this.options.defaultProfile ?? DEFAULT_PROFILE,
      backend: overrides.backend ?? 'rex',
      parentSessionId: undefined,
      taskId: undefined,
      createdAt: now,
      metadata: { role: 'manager', ...(overrides.metadata ?? {}) },
    };
    const isolation = this.isolation.create('manager', spec.id);
    spec.metadata = { ...spec.metadata, isolation };
    const session = await this.supervisor.create(spec);
    this.epochs.create({ session, objective: 'Maintain the ManagerBot conversation and coordinate work.' });
    return session;
  }

  submitInput(input: InputEnvelope, managerSessionId: string): WakeRequest {
    this.store.appendEvent({
      type: 'session.input',
      sessionId: managerSessionId,
      actor: input.actorId,
      payload: input,
    });
    return this.scheduler.schedule({
      sessionId: managerSessionId,
      reason: 'user_input',
      payload: { source: input.source, conversationId: input.conversationId },
    });
  }

  scheduleManagerTurn(managerSessionId: string, wakeAt: number, payload: Record<string, unknown> = {}): WakeRequest {
    return this.scheduler.schedule({ sessionId: managerSessionId, reason: 'scheduled_job', wakeAt, payload });
  }

  async rotateEpoch(managerSessionId: string, objective: string, reason: string): Promise<void> {
    const session = this.supervisor.get(managerSessionId);
    const previous = session.epochId;
    const handoff = this.epochs.rollover({ session, objective, decisions: [`epoch rollover: ${reason}`] }, previous);
    session.epochId = handoff.epochId;
    this.store.upsertSession(session);
  }

  async switchProfile(managerSessionId: string, profile: ProviderProfile): Promise<SessionRecord> {
    const session = this.supervisor.get(managerSessionId);
    const previous = session.epochId;
    const handoff = this.epochs.rollover({ session, objective: `Continue ManagerBot with ${profile.provider}/${profile.model}.` }, previous);
    session.epochId = handoff.epochId;
    this.store.upsertSession(session);
    const restarted = await this.supervisor.replaceProvider(managerSessionId, profile, 'manager-command');
    this.store.appendEvent({
      type: 'session.state_changed',
      sessionId: managerSessionId,
      actor: 'manager-command',
      payload: { state: session.state, provider: profile.provider, model: profile.model, reason: 'runtime/model switch' },
    });
    return restarted;
  }

  /** Scheduled jobs are intentionally manager-only. Heavy work must be
   * explicitly dispatched by the ManagerBot after a user request. */
  canSpawnWorker(origin: 'scheduled_job' | 'user_request' | 'manager_plan'): boolean {
    return origin !== 'scheduled_job';
  }

  async spawnWorker(managerSessionId: string, input: Omit<SessionSpec, 'id' | 'kind' | 'parentSessionId'>, origin: 'user_request' | 'manager_plan' | 'scheduled_job'): Promise<SessionRecord> {
    if (!this.canSpawnWorker(origin)) throw new Error('scheduled jobs cannot spawn worker sessions');
    const id = newId('worker');
    const isolation = this.isolation.create('worker', id);
    return this.supervisor.create({
      ...input,
      id,
      kind: 'worker',
      parentSessionId: managerSessionId,
      createdAt: Date.now(),
      metadata: { ...(input.metadata ?? {}), isolation },
    });
  }
}

export function defaultRuntimeDataPath(dataDir: string): string {
  return join(dataDir, 'runtime', 'runtime.sqlite');
}


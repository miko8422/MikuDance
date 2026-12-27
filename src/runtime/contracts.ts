/**
 * Stable contracts for the MikuBot foundation runtime.
 *
 * The contracts deliberately know nothing about Lark, chat products, news feeds, or
 * a particular model vendor. Those concerns belong to ManagerBot applications
 * and provider plugins.
 */

export type SessionKind = 'manager' | 'worker';
export type SessionState =
  | 'created'
  | 'starting'
  | 'idle'
  | 'working'
  | 'waiting_input'
  | 'blocked'
  | 'completed'
  | 'failed'
  | 'archived'
  | 'closed';

export type ProviderId = 'codex' | 'claude' | 'agy' | (string & {});
export type BackendId = 'rex' | 'native-process' | (string & {});

export interface ProviderProfile {
  provider: ProviderId;
  model: string;
  reasoningMode?: string;
  sandboxPolicy?: string;
  toolsProfile: string;
  mcpProfile: string;
  skillsProfile: string;
  contextBudget: number;
}

export interface SessionSpec {
  id: string;
  kind: SessionKind;
  title?: string;
  cwd: string;
  provider: ProviderProfile;
  backend: BackendId;
  parentSessionId?: string;
  taskId?: string;
  createdAt?: number;
  metadata?: Record<string, unknown>;
}

export interface SessionRecord extends SessionSpec {
  state: SessionState;
  epochId?: string;
  lastActivityAt: number;
  closedAt?: number;
  archivedAt?: number;
  terminalId?: string;
}

export type RuntimeEventType =
  | 'session.created'
  | 'session.state_changed'
  | 'session.output'
  | 'session.input'
  | 'session.control_queued'
  | 'session.control_applied'
  | 'session.error'
  | 'session.completed'
  | 'session.closed'
  | 'session.archived'
  | 'epoch.created'
  | 'epoch.handoff_written'
  | 'wake.requested'
  | 'wake.claimed'
  | 'wake.acked'
  | 'wake.failed'
  | 'schedule.fired';

export interface RuntimeEvent<T = unknown> {
  sequence: number;
  id: string;
  type: RuntimeEventType;
  sessionId?: string;
  epochId?: string;
  at: number;
  actor: string;
  payload: T;
}

export type ControlMode = 'queue' | 'steer' | 'interrupt' | 'close';

export interface ControlMessage {
  id: string;
  sessionId: string;
  mode: ControlMode;
  payload: string;
  createdAt: number;
  requestedBy: string;
  idempotencyKey: string;
}

export type WakeReason =
  | 'user_input'
  | 'worker_state_change'
  | 'worker_output'
  | 'deadline'
  | 'scheduled_job'
  | 'manual_watch'
  | 'recovery_scan';

export interface WakeRequest {
  id: string;
  sessionId: string;
  reason: WakeReason;
  wakeAt: number;
  payload?: Record<string, unknown>;
  status: 'pending' | 'claimed' | 'acked' | 'failed';
  attempts: number;
  createdAt: number;
}

export interface HandoffPacket {
  logicalSessionId: string;
  epochId: string;
  previousEpochId?: string;
  objective: string;
  commitments: string[];
  constraints: string[];
  openQuestions: string[];
  activeWorkers: Array<Pick<SessionRecord, 'id' | 'state' | 'title' | 'taskId'>>;
  pendingControls: ControlMessage[];
  decisions: string[];
  lastEventSequence: number;
  evidenceRefs: string[];
  createdAt: number;
}

export interface ArchiveRecord {
  sessionId: string;
  taskId?: string;
  summary: string;
  evidenceRefs: string[];
  artifactRefs: string[];
  eventStart: number;
  eventEnd: number;
  provider: ProviderId;
  model: string;
  startedAt: number;
  finishedAt: number;
  status: 'completed' | 'failed' | 'cancelled';
}

export interface ExecutionHandle {
  terminalId: string;
  backend: BackendId;
}

export interface ExecutionBackend {
  readonly id: BackendId;
  create(spec: SessionSpec): Promise<ExecutionHandle>;
  capture(handle: ExecutionHandle): Promise<string>;
  send(handle: ExecutionHandle, text: string): Promise<void>;
  wait(handle: ExecutionHandle, timeoutMs?: number): Promise<SessionState>;
  close(handle: ExecutionHandle): Promise<void>;
}

export interface ProviderAdapter {
  readonly id: ProviderId;
  readonly capabilities: ReadonlySet<'queue' | 'steer' | 'interrupt' | 'status' | 'resume'>;
  buildCommand(profile: ProviderProfile): { bin: string; args: string[] };
  normalizeState(raw: string): SessionState;
}

export interface InputEnvelope {
  source: string;
  conversationId: string;
  actorId: string;
  text?: string;
  structuredIntent?: unknown;
  attachments?: Array<{ name: string; mimeType?: string; uri: string }>;
  replyTarget?: Record<string, unknown>;
  capabilities?: string[];
}

export interface InputAdapter {
  readonly id: string;
  normalize(input: unknown): InputEnvelope;
}

export interface MemoryProvider {
  readonly id: string;
  recall(namespace: string, query: string, limit?: number): Promise<string[]>;
  remember(namespace: string, value: string, refs?: string[]): Promise<void>;
}

export function newId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}


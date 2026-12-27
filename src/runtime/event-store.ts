import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { openDatabaseSyncOrThrow, type DatabaseSyncLike } from '../services/sqlite-compat.js';
import {
  type ArchiveRecord,
  type HandoffPacket,
  type RuntimeEvent,
  type RuntimeEventType,
  type SessionRecord,
  type WakeRequest,
  newId,
} from './contracts.js';

export interface AppendEventInput<T = unknown> {
  type: RuntimeEventType;
  sessionId?: string;
  epochId?: string;
  actor: string;
  payload: T;
  at?: number;
}

export interface RuntimeStore {
  appendEvent<T>(event: AppendEventInput<T>): RuntimeEvent<T>;
  listEvents(sessionId: string, afterSequence?: number, limit?: number): RuntimeEvent[];
  latestSequence(): number;
  upsertSession(session: SessionRecord): void;
  getSession(sessionId: string): SessionRecord | undefined;
  listSessions(kind?: SessionRecord['kind']): SessionRecord[];
  saveHandoff(packet: HandoffPacket): void;
  getHandoff(sessionId: string): HandoffPacket | undefined;
  saveArchive(record: ArchiveRecord): void;
  getArchive(sessionId: string): ArchiveRecord | undefined;
  listArchives(limit?: number): ArchiveRecord[];
  enqueueWake(request: WakeRequest): void;
  claimDueWakes(now?: number, limit?: number): WakeRequest[];
  ackWake(id: string): void;
  failWake(id: string): void;
  close(): void;
}

const SCHEMA = `
PRAGMA journal_mode=WAL;
PRAGMA busy_timeout=5000;
CREATE TABLE IF NOT EXISTS runtime_events (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  type TEXT NOT NULL,
  session_id TEXT,
  epoch_id TEXT,
  at INTEGER NOT NULL,
  actor TEXT NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS runtime_events_session_idx ON runtime_events(session_id, sequence);
CREATE TABLE IF NOT EXISTS runtime_sessions (
  session_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  title TEXT,
  cwd TEXT NOT NULL,
  provider TEXT NOT NULL,
  backend TEXT NOT NULL,
  parent_session_id TEXT,
  task_id TEXT,
  state TEXT NOT NULL,
  epoch_id TEXT,
  terminal_id TEXT,
  metadata TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_activity_at INTEGER NOT NULL,
  closed_at INTEGER,
  archived_at INTEGER
);
CREATE INDEX IF NOT EXISTS runtime_sessions_kind_idx ON runtime_sessions(kind, state);
CREATE TABLE IF NOT EXISTS runtime_handoffs (
  session_id TEXT PRIMARY KEY,
  packet TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS runtime_archives (
  session_id TEXT PRIMARY KEY,
  record TEXT NOT NULL,
  finished_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS runtime_archives_finished_idx ON runtime_archives(finished_at DESC);
CREATE TABLE IF NOT EXISTS runtime_wakes (
  wake_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  wake_at INTEGER NOT NULL,
  payload TEXT,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS runtime_wakes_due_idx ON runtime_wakes(status, wake_at);
`;

function parseJson<T>(value: unknown, fallback: T): T {
  try {
    return JSON.parse(String(value)) as T;
  } catch {
    return fallback;
  }
}

function rowToSession(row: Record<string, unknown>): SessionRecord {
  return {
    id: String(row.session_id),
    kind: String(row.kind) as SessionRecord['kind'],
    title: row.title == null ? undefined : String(row.title),
    cwd: String(row.cwd),
    provider: parseJson(row.provider, { provider: 'codex', model: 'unknown', toolsProfile: 'default', mcpProfile: 'default', skillsProfile: 'default', contextBudget: 16_000 }),
    backend: String(row.backend),
    parentSessionId: row.parent_session_id == null ? undefined : String(row.parent_session_id),
    taskId: row.task_id == null ? undefined : String(row.task_id),
    state: String(row.state) as SessionRecord['state'],
    epochId: row.epoch_id == null ? undefined : String(row.epoch_id),
    terminalId: row.terminal_id == null ? undefined : String(row.terminal_id),
    metadata: parseJson<Record<string, unknown>>(row.metadata, {}),
    createdAt: Number(row.created_at),
    lastActivityAt: Number(row.last_activity_at),
    closedAt: row.closed_at == null ? undefined : Number(row.closed_at),
    archivedAt: row.archived_at == null ? undefined : Number(row.archived_at),
  };
}

function rowToEvent(row: Record<string, unknown>): RuntimeEvent {
  return {
    sequence: Number(row.sequence),
    id: String(row.event_id),
    type: String(row.type) as RuntimeEventType,
    sessionId: row.session_id == null ? undefined : String(row.session_id),
    epochId: row.epoch_id == null ? undefined : String(row.epoch_id),
    at: Number(row.at),
    actor: String(row.actor),
    payload: parseJson(row.payload, null),
  };
}

function rowToWake(row: Record<string, unknown>): WakeRequest {
  return {
    id: String(row.wake_id),
    sessionId: String(row.session_id),
    reason: String(row.reason) as WakeRequest['reason'],
    wakeAt: Number(row.wake_at),
    payload: row.payload == null ? undefined : parseJson<Record<string, unknown>>(row.payload, {}),
    status: String(row.status) as WakeRequest['status'],
    attempts: Number(row.attempts),
    createdAt: Number(row.created_at),
  };
}

export class SqliteRuntimeStore implements RuntimeStore {
  readonly db: DatabaseSyncLike;

  constructor(readonly path: string) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = openDatabaseSyncOrThrow(path);
    this.db.exec(SCHEMA);
  }

  appendEvent<T>(event: AppendEventInput<T>): RuntimeEvent<T> {
    const at = event.at ?? Date.now();
    const id = newId('evt');
    const result = this.db.prepare(`
      INSERT INTO runtime_events(event_id, type, session_id, epoch_id, at, actor, payload)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, event.type, event.sessionId ?? null, event.epochId ?? null, at, event.actor, JSON.stringify(event.payload));
    return { sequence: Number(result.lastInsertRowid), id, ...event, at };
  }

  listEvents(sessionId: string, afterSequence = 0, limit = 1000): RuntimeEvent[] {
    return (this.db.prepare(`
      SELECT sequence, event_id, type, session_id, epoch_id, at, actor, payload
      FROM runtime_events WHERE session_id=? AND sequence>? ORDER BY sequence ASC LIMIT ?
    `).all(sessionId, afterSequence, limit) as Record<string, unknown>[]).map(rowToEvent);
  }

  latestSequence(): number {
    const row = this.db.prepare('SELECT COALESCE(MAX(sequence), 0) AS sequence FROM runtime_events').get() as Record<string, unknown>;
    return Number(row.sequence ?? 0);
  }

  upsertSession(session: SessionRecord): void {
    this.db.prepare(`
      INSERT INTO runtime_sessions(
        session_id, kind, title, cwd, provider, backend, parent_session_id, task_id,
        state, epoch_id, terminal_id, metadata, created_at, last_activity_at, closed_at, archived_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        kind=excluded.kind, title=excluded.title, cwd=excluded.cwd, provider=excluded.provider,
        backend=excluded.backend, parent_session_id=excluded.parent_session_id, task_id=excluded.task_id,
        state=excluded.state, epoch_id=excluded.epoch_id, terminal_id=excluded.terminal_id,
        metadata=excluded.metadata, created_at=excluded.created_at, last_activity_at=excluded.last_activity_at,
        closed_at=excluded.closed_at, archived_at=excluded.archived_at
    `).run(
      session.id, session.kind, session.title ?? null, session.cwd, JSON.stringify(session.provider), session.backend,
      session.parentSessionId ?? null, session.taskId ?? null, session.state, session.epochId ?? null,
      session.terminalId ?? null, JSON.stringify(session.metadata ?? {}), session.createdAt ?? Date.now(),
      session.lastActivityAt, session.closedAt ?? null, session.archivedAt ?? null,
    );
  }

  getSession(sessionId: string): SessionRecord | undefined {
    const row = this.db.prepare('SELECT * FROM runtime_sessions WHERE session_id=?').get(sessionId) as Record<string, unknown> | undefined;
    return row ? rowToSession(row) : undefined;
  }

  listSessions(kind?: SessionRecord['kind']): SessionRecord[] {
    const rows = kind
      ? this.db.prepare('SELECT * FROM runtime_sessions WHERE kind=? ORDER BY last_activity_at DESC').all(kind)
      : this.db.prepare('SELECT * FROM runtime_sessions ORDER BY last_activity_at DESC').all();
    return (rows as Record<string, unknown>[]).map(rowToSession);
  }

  saveHandoff(packet: HandoffPacket): void {
    this.db.prepare(`
      INSERT INTO runtime_handoffs(session_id, packet, created_at) VALUES (?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET packet=excluded.packet, created_at=excluded.created_at
    `).run(packet.logicalSessionId, JSON.stringify(packet), packet.createdAt);
  }

  getHandoff(sessionId: string): HandoffPacket | undefined {
    const row = this.db.prepare('SELECT packet FROM runtime_handoffs WHERE session_id=?').get(sessionId) as Record<string, unknown> | undefined;
    return row ? parseJson<HandoffPacket | undefined>(row.packet, undefined) : undefined;
  }

  saveArchive(record: ArchiveRecord): void {
    this.db.prepare(`
      INSERT INTO runtime_archives(session_id, record, finished_at) VALUES (?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET record=excluded.record, finished_at=excluded.finished_at
    `).run(record.sessionId, JSON.stringify(record), record.finishedAt);
  }

  getArchive(sessionId: string): ArchiveRecord | undefined {
    const row = this.db.prepare('SELECT record FROM runtime_archives WHERE session_id=?').get(sessionId) as Record<string, unknown> | undefined;
    return row ? parseJson<ArchiveRecord | undefined>(row.record, undefined) : undefined;
  }

  listArchives(limit = 100): ArchiveRecord[] {
    const rows = this.db.prepare('SELECT record FROM runtime_archives ORDER BY finished_at DESC LIMIT ?').all(limit) as Record<string, unknown>[];
    return rows.map(row => parseJson<ArchiveRecord>(row.record, {
      sessionId: '', summary: '', evidenceRefs: [], artifactRefs: [], eventStart: 0, eventEnd: 0,
      provider: 'unknown', model: 'unknown', startedAt: 0, finishedAt: 0, status: 'failed',
    }));
  }

  enqueueWake(request: WakeRequest): void {
    this.db.prepare(`
      INSERT INTO runtime_wakes(wake_id, session_id, reason, wake_at, payload, status, attempts, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(request.id, request.sessionId, request.reason, request.wakeAt, request.payload ? JSON.stringify(request.payload) : null, request.status, request.attempts, request.createdAt);
  }

  claimDueWakes(now = Date.now(), limit = 50): WakeRequest[] {
    const rows = this.db.prepare(`
      SELECT * FROM runtime_wakes WHERE status='pending' AND wake_at<=? ORDER BY wake_at ASC LIMIT ?
    `).all(now, limit) as Record<string, unknown>[];
    const wakes = rows.map(rowToWake);
    for (const wake of wakes) {
      this.db.prepare(`UPDATE runtime_wakes SET status='claimed', attempts=attempts+1 WHERE wake_id=? AND status='pending'`).run(wake.id);
      wake.status = 'claimed';
      wake.attempts += 1;
    }
    return wakes;
  }

  ackWake(id: string): void {
    this.db.prepare("UPDATE runtime_wakes SET status='acked' WHERE wake_id=?").run(id);
  }

  failWake(id: string): void {
    this.db.prepare(`
      UPDATE runtime_wakes
      SET status=CASE WHEN attempts < 5 THEN 'pending' ELSE 'failed' END,
          wake_at=CASE WHEN attempts < 5 THEN ? ELSE wake_at END
      WHERE wake_id=?
    `).run(Date.now() + 1000, id);
  }

  close(): void {
    this.db.close();
  }
}


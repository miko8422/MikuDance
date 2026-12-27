// ManagerBot session lifecycle ("epochs"). Each user's ManagerBot DM session
// lives for a fixed window after their last completed request, then decays on
// the user's logarithmic curve; when due and idle it is rotated: memory and a
// handoff are curated from the conversation, then the session is closed so the
// next message starts fresh with the handoff in its instructions.
//
// Timing comes from MikuBot Runtime's own logs, so it works for any CLI: the chat's
// inbound queue (user messages) and the session's turn-sends (bot replies).
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { openDatabaseSyncOrThrow, type DatabaseSyncLike } from '../services/sqlite-compat.js';

// ─── retention formula (pure) ──────────────────────────────────────────────

export interface RetentionConfig {
  fixedRetentionSeconds: number;
  Wa: number; Wb: number; SMin: number; SMax: number; K: number; TSeconds: number;
}

export const DEFAULT_RETENTION: RetentionConfig = {
  fixedRetentionSeconds: 7200, Wa: 0.15, Wb: 0.10, SMin: 0.5, SMax: 2.0, K: 1.0, TSeconds: 900,
};

export function validateRetention(c: RetentionConfig): void {
  const v = [c.fixedRetentionSeconds, c.Wa, c.Wb, c.SMin, c.SMax, c.K, c.TSeconds];
  if (v.some(x => !Number.isFinite(x))) throw new Error('retention values must be finite');
  if (c.fixedRetentionSeconds < 0 || c.Wa < 0 || c.Wb < 0 || c.SMin < 0 || c.SMin > c.SMax || c.K <= 0 || c.TSeconds <= 0) {
    throw new Error('invalid retention config');
  }
}

export function codePoints(text: string): number { return Array.from(text).length; }

/** S0 = clamp(Wa·ln(1+L) + Wb·ln(1+E), SMin, SMax). */
export function initialScore(requestLength: number, executionSeconds: number, c: RetentionConfig): number {
  validateRetention(c);
  if (!(requestLength >= 0) || !(executionSeconds >= 0)) throw new Error('invalid retention input');
  return Math.min(c.SMax, Math.max(c.SMin, c.Wa * Math.log1p(requestLength) + c.Wb * Math.log1p(executionSeconds)));
}

/** Earliest close time: completedAt + fixed window + T·(e^(S0/K) − 1). */
export function dueAt(completedAtMs: number, s0: number, c: RetentionConfig): number {
  const due = completedAtMs + c.fixedRetentionSeconds * 1000 + Math.ceil(c.TSeconds * Math.expm1(s0 / c.K) * 1000);
  if (!Number.isSafeInteger(due)) throw new Error('retention deadline not representable');
  return due;
}

/** S(τ) = max(0, S0 − K·ln(1 + τ/T)), τ counted after the fixed window. */
export function scoreAt(nowMs: number, completedAtMs: number, s0: number, c: RetentionConfig): number {
  const tau = Math.max(0, (nowMs - completedAtMs) / 1000 - c.fixedRetentionSeconds);
  return Math.max(0, s0 - c.K * Math.log1p(tau / c.TSeconds));
}

// ─── conversation from miku-runtime logs ─────────────────────────────────────────

export interface ConvMessage { role: 'user' | 'assistant'; text: string; at: number; }

/** Routine / watcher / trigger turns are not part of the conversation. */
function isConversationTurn(turnId: unknown): boolean {
  return typeof turnId !== 'string' || !/^(schedule:|trg_|trigger:|watch:)/.test(turnId);
}

/** `anchor` is the chat id for chat-scope sessions, the topic root id for thread-scope ones. */
export function readConversation(dataDir: string, anchor: string, sessionId: string, sinceMs: number): ConvMessage[] {
  const out: ConvMessage[] = [];
  const queue = join(dataDir, 'queues', `${anchor}.jsonl`);
  if (existsSync(queue)) {
    for (const line of readFileSync(queue, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      let r: Record<string, unknown>;
      try { r = JSON.parse(line); } catch { continue; }
      const at = Number(r.createTime);
      const text = typeof r.content === 'string' ? r.content.trim() : '';
      if (r.senderType !== 'user' || !text || text.startsWith('/') || !(at >= sinceMs)) continue;
      out.push({ role: 'user', text, at });
    }
  }
  const sends = join(dataDir, 'turn-sends', `${sessionId}.jsonl`);
  if (existsSync(sends)) {
    for (const line of readFileSync(sends, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      let r: Record<string, unknown>;
      try { r = JSON.parse(line); } catch { continue; }
      const at = Number(r.sentAtMs);
      const text = typeof r.previewText === 'string' ? r.previewText.trim() : '';
      if (!text || !(at >= sinceMs) || !isConversationTurn(r.turnId)) continue;
      out.push({ role: 'assistant', text, at });
    }
  }
  return out.sort((a, b) => a.at - b.at);
}

export interface TurnStats {
  lastUserAt?: number;
  lastReplyAt?: number;
  /** The latest request group (user messages since the previous reply) has been answered. */
  answered: boolean;
  requestLength: number;
  executionSeconds: number;
}

/** Stats of the latest request: the run of user messages ending at the last
 *  user message, answered by the last bot reply after it (a turn may contain
 *  several bot messages; the last one completes it). */
export function turnStats(conv: ConvMessage[]): TurnStats {
  const lastUserIdx = conv.map(m => m.role).lastIndexOf('user');
  const lastReply = conv.filter(m => m.role === 'assistant').at(-1);
  const lastUserAt = lastUserIdx >= 0 ? conv[lastUserIdx]!.at : undefined;
  const lastReplyAt = lastReply?.at;
  if (lastUserAt === undefined || lastReplyAt === undefined || lastReplyAt < lastUserAt) {
    return { lastUserAt, lastReplyAt, answered: lastUserAt === undefined && lastReplyAt !== undefined, requestLength: 0, executionSeconds: 0 };
  }
  let first = lastUserIdx;
  while (first > 0 && conv[first - 1]!.role === 'user') first--;
  const group = conv.slice(first, lastUserIdx + 1);
  return {
    lastUserAt, lastReplyAt, answered: true,
    requestLength: group.reduce((n, u) => n + codePoints(u.text), 0),
    executionSeconds: Math.max(0, (lastReplyAt - group[0]!.at) / 1000),
  };
}

// ─── epochs ────────────────────────────────────────────────────────────────

export type EpochState = 'active' | 'rotating' | 'closed' | 'failed';

export interface Epoch {
  sessionId: string;
  userId: string;
  chatId: string;
  /** Queue key of the conversation (chat id, or topic root for thread scope). */
  anchor: string;
  startedAt: number;
  lastUserAt: number;
  lastReplyAt: number;
  requestLength: number;
  executionSeconds: number;
  initialScore: number;
  dueAt: number;
  config: RetentionConfig;
  generation: number;
  state: EpochState;
  /** Conversation before this time has been curated into memory. */
  curatedUntil: number;
  /** The user asked for a fresh conversation (/new): rotate as soon as it's idle. */
  rotateRequested: boolean;
  attempts: number;
  error?: string;
  closeReason?: string;
  updatedAt: number;
}

const SCHEMA = `
PRAGMA journal_mode=WAL;
PRAGMA busy_timeout=5000;
CREATE TABLE IF NOT EXISTS epochs (
  session_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  last_user_at INTEGER NOT NULL DEFAULT 0,
  last_reply_at INTEGER NOT NULL DEFAULT 0,
  request_length INTEGER NOT NULL DEFAULT 0,
  execution_seconds REAL NOT NULL DEFAULT 0,
  initial_score REAL NOT NULL DEFAULT 0,
  due_at INTEGER NOT NULL DEFAULT 0,
  config TEXT NOT NULL,
  generation INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL,
  curated_until INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  close_reason TEXT,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS epochs_user_idx ON epochs(user_id);
CREATE TABLE IF NOT EXISTS handoffs (
  user_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
`;

function rowToEpoch(r: Record<string, unknown>): Epoch {
  return {
    sessionId: String(r.session_id), userId: String(r.user_id), chatId: String(r.chat_id), anchor: String(r.anchor ?? r.chat_id),
    startedAt: Number(r.started_at), lastUserAt: Number(r.last_user_at), lastReplyAt: Number(r.last_reply_at),
    requestLength: Number(r.request_length), executionSeconds: Number(r.execution_seconds),
    initialScore: Number(r.initial_score), dueAt: Number(r.due_at),
    config: JSON.parse(String(r.config)) as RetentionConfig,
    generation: Number(r.generation), state: String(r.state) as EpochState,
    curatedUntil: Number(r.curated_until), rotateRequested: Number(r.rotate_requested ?? 0) === 1, attempts: Number(r.attempts),
    error: r.error ? String(r.error) : undefined, closeReason: r.close_reason ? String(r.close_reason) : undefined,
    updatedAt: Number(r.updated_at),
  };
}

export class EpochStore {
  readonly db: DatabaseSyncLike;

  constructor(readonly path: string) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = openDatabaseSyncOrThrow(path);
    this.db.exec(SCHEMA);
    try { this.db.exec('ALTER TABLE epochs ADD COLUMN anchor TEXT'); } catch { /* already migrated */ }
    try { this.db.exec('ALTER TABLE epochs ADD COLUMN rotate_requested INTEGER NOT NULL DEFAULT 0'); } catch { /* already migrated */ }
  }

  close(): void { this.db.close(); }

  get(sessionId: string): Epoch | undefined {
    const r = this.db.prepare('SELECT * FROM epochs WHERE session_id=?').get(sessionId) as Record<string, unknown> | undefined;
    return r ? rowToEpoch(r) : undefined;
  }

  ensure(input: { sessionId: string; userId: string; chatId: string; anchor?: string; startedAt: number; config: RetentionConfig; now?: number }): Epoch {
    const now = input.now ?? Date.now();
    this.db.prepare(`INSERT OR IGNORE INTO epochs(session_id, user_id, chat_id, anchor, started_at, config, state, updated_at)
      VALUES(?,?,?,?,?,?,'active',?)`).run(input.sessionId, input.userId, input.chatId, input.anchor ?? input.chatId, input.startedAt, JSON.stringify(input.config), now);
    return this.get(input.sessionId)!;
  }

  /** Epochs that still need attention (not closed). */
  open(): Epoch[] {
    return (this.db.prepare(`SELECT * FROM epochs WHERE state IN ('active','rotating','failed') ORDER BY updated_at`).all() as Array<Record<string, unknown>>).map(rowToEpoch);
  }

  forUser(userId: string, limit = 20): Epoch[] {
    return (this.db.prepare('SELECT * FROM epochs WHERE user_id=? ORDER BY started_at DESC LIMIT ?').all(userId, limit) as Array<Record<string, unknown>>).map(rowToEpoch);
  }

  /** New completed request: restart the window from it (never accumulates old scores). */
  recordCompletion(sessionId: string, s: { lastUserAt: number; lastReplyAt: number; requestLength: number; executionSeconds: number }, config: RetentionConfig, now = Date.now()): Epoch {
    const s0 = initialScore(s.requestLength, s.executionSeconds, config);
    const due = dueAt(s.lastReplyAt, s0, config);
    this.db.prepare(`UPDATE epochs SET last_user_at=?, last_reply_at=?, request_length=?, execution_seconds=?, initial_score=?, due_at=?,
        config=?, generation=generation+1, state='active', updated_at=? WHERE session_id=?`)
      .run(s.lastUserAt, s.lastReplyAt, s.requestLength, s.executionSeconds, s0, due, JSON.stringify(config), now, sessionId);
    return this.get(sessionId)!;
  }

  /** A new user message arrived: invalidate any pending decision. */
  bump(sessionId: string, lastUserAt: number, now = Date.now()): void {
    this.db.prepare(`UPDATE epochs SET last_user_at=?, generation=generation+1, state=CASE WHEN state='rotating' THEN 'active' ELSE state END, updated_at=? WHERE session_id=?`)
      .run(lastUserAt, now, sessionId);
  }

  /** /new: rotate this conversation (save memory + handoff) once it is idle. */
  requestRotation(sessionId: string, now = Date.now()): boolean {
    return Number(this.db.prepare(`UPDATE epochs SET rotate_requested=1, attempts=0,
        state=CASE WHEN state='failed' THEN 'active' ELSE state END, updated_at=? WHERE session_id=? AND state!='closed'`)
      .run(now, sessionId).changes) === 1;
  }

  /** Conditional transition: only if nobody bumped the generation meanwhile. */
  beginRotation(sessionId: string, generation: number, now = Date.now()): boolean {
    return Number(this.db.prepare(`UPDATE epochs SET state='rotating', attempts=attempts+1, updated_at=?
        WHERE session_id=? AND generation=? AND (state IN ('active','failed') OR (state='rotating' AND updated_at < ?))`)
      .run(now, sessionId, generation, now - STALE_ROTATION_MS).changes) === 1;
  }

  setCurated(sessionId: string, until: number, now = Date.now()): void {
    this.db.prepare('UPDATE epochs SET curated_until=MAX(curated_until, ?), error=NULL, updated_at=? WHERE session_id=?').run(until, now, sessionId);
  }

  finish(sessionId: string, reason: string, now = Date.now()): void {
    this.db.prepare(`UPDATE epochs SET state='closed', close_reason=?, updated_at=? WHERE session_id=?`).run(reason, now, sessionId);
  }

  abort(sessionId: string, now = Date.now()): void {
    this.db.prepare(`UPDATE epochs SET state='active', updated_at=? WHERE session_id=? AND state='rotating'`).run(now, sessionId);
  }

  fail(sessionId: string, error: string, now = Date.now()): void {
    this.db.prepare(`UPDATE epochs SET state='failed', error=?, updated_at=? WHERE session_id=?`).run(error.slice(0, 500), now, sessionId);
  }

  saveHandoff(userId: string, sessionId: string, content: string, now = Date.now()): void {
    this.db.prepare('INSERT OR REPLACE INTO handoffs(user_id, session_id, content, created_at) VALUES(?,?,?,?)').run(userId, sessionId, content, now);
  }

  handoff(userId: string): { sessionId: string; content: string; createdAt: number } | undefined {
    const r = this.db.prepare('SELECT * FROM handoffs WHERE user_id=?').get(userId) as Record<string, unknown> | undefined;
    return r ? { sessionId: String(r.session_id), content: String(r.content), createdAt: Number(r.created_at) } : undefined;
  }
}

// ─── decision (pure) ───────────────────────────────────────────────────────

export type LifecycleAction =
  | { kind: 'none' }
  | { kind: 'record'; stats: TurnStats }
  | { kind: 'bump'; lastUserAt: number }
  | { kind: 'rotate' }
  | { kind: 'curate_closed' };

/** Retry a failed rotation/curation after this long. */
export const RETRY_AFTER_MS = 10 * 60_000;
/** A rotation still "in progress" after this long was interrupted (e.g. restart). */
export const STALE_ROTATION_MS = 30 * 60_000;

export function decide(epoch: Epoch, obs: { alive: boolean; busy: boolean; stats: TurnStats }, now: number): LifecycleAction {
  const waiting = (epoch.state === 'failed' && now - epoch.updatedAt < RETRY_AFTER_MS)
    || (epoch.state === 'rotating' && now - epoch.updatedAt < STALE_ROTATION_MS);
  if (!obs.alive) return epoch.state === 'closed' || waiting ? { kind: 'none' } : { kind: 'curate_closed' };
  const s = obs.stats;
  if (s.lastUserAt !== undefined && s.lastUserAt > epoch.lastUserAt && !(s.answered && (s.lastReplyAt ?? 0) > epoch.lastReplyAt)) {
    return { kind: 'bump', lastUserAt: s.lastUserAt };
  }
  if (s.answered && s.lastReplyAt !== undefined && s.lastReplyAt > epoch.lastReplyAt) return { kind: 'record', stats: s };
  // Nothing said yet counts as idle for an explicit /new.
  const idle = s.answered || (epoch.rotateRequested && s.lastUserAt === undefined);
  if (obs.busy || !idle || waiting) return { kind: 'none' };
  if (epoch.rotateRequested || (epoch.dueAt && now >= epoch.dueAt)) return { kind: 'rotate' };
  return { kind: 'none' };
}

// Per-user long-term memory ("memory bank"). Only durable, conversation-born
// knowledge lives here: preferences (incl. style adjustments on top of the
// role card), facts about the user and their work, decisions, open
// commitments, corrections. Session launches/status (registry), news (news
// DB) and small talk never do. Every read and write is keyed by user_id in
// code; a model can't name another user.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { openDatabaseSyncOrThrow, type DatabaseSyncLike } from '../services/sqlite-compat.js';

export const MEMORY_TOPICS = ['preferences', 'about', 'projects', 'people', 'decisions', 'commitments'] as const;
export type MemoryTopic = typeof MEMORY_TOPICS[number];

export const TOPIC_TITLES: Record<MemoryTopic, string> = {
  preferences: 'Preferences & style',
  about: 'About the user',
  projects: 'Projects & work',
  people: 'People',
  decisions: 'Decisions & conventions',
  commitments: 'Open commitments',
};

/** Keep the bank small enough to sit in the session's instructions. */
export const MAX_MEMORIES_PER_USER = 120;
const MAX_TEXT = 400;

export interface MemoryEntry {
  memId: string;
  userId: string;
  topic: MemoryTopic;
  text: string;
  /** 'user' (explicitly asked) or 'curator:<sessionId>'. */
  source: string;
  createdAt: number;
  updatedAt: number;
}

export type MemoryOp =
  | { op: 'add'; topic: string; text: string }
  | { op: 'update'; id: string; text: string; topic?: string }
  | { op: 'delete'; id: string };

const SCHEMA = `
PRAGMA journal_mode=WAL;
PRAGMA busy_timeout=5000;
CREATE TABLE IF NOT EXISTS memories (
  mem_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  topic TEXT NOT NULL,
  text TEXT NOT NULL,
  source TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS memories_user_idx ON memories(user_id);
`;

export function asTopic(topic: string | undefined): MemoryTopic {
  const t = (topic ?? '').trim().toLowerCase();
  return (MEMORY_TOPICS as readonly string[]).includes(t) ? t as MemoryTopic : 'about';
}

function cleanText(text: string): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > MAX_TEXT ? `${t.slice(0, MAX_TEXT - 1)}…` : t;
}

function rowToMemory(r: Record<string, unknown>): MemoryEntry {
  return {
    memId: String(r.mem_id), userId: String(r.user_id), topic: asTopic(String(r.topic)), text: String(r.text),
    source: String(r.source), createdAt: Number(r.created_at), updatedAt: Number(r.updated_at),
  };
}

export class MemoryStore {
  readonly db: DatabaseSyncLike;

  constructor(readonly path: string) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = openDatabaseSyncOrThrow(path);
    this.db.exec(SCHEMA);
  }

  close(): void { this.db.close(); }

  list(userId: string, topic?: MemoryTopic): MemoryEntry[] {
    const rows = topic
      ? this.db.prepare('SELECT * FROM memories WHERE user_id=? AND topic=? ORDER BY created_at').all(userId, topic)
      : this.db.prepare('SELECT * FROM memories WHERE user_id=? ORDER BY topic, created_at').all(userId);
    return (rows as Array<Record<string, unknown>>).map(rowToMemory);
  }

  add(userId: string, topic: string, text: string, source: string, now = Date.now()): MemoryEntry {
    const body = cleanText(text);
    if (!body) throw new Error('empty memory');
    const dup = this.db.prepare('SELECT * FROM memories WHERE user_id=? AND lower(text)=lower(?)').get(userId, body) as Record<string, unknown> | undefined;
    if (dup) return rowToMemory(dup);
    if (this.list(userId).length >= MAX_MEMORIES_PER_USER) throw new Error(`memory bank full (${MAX_MEMORIES_PER_USER}); forget something first`);
    const memId = `m${randomBytes(3).toString('hex')}`;
    this.db.prepare('INSERT INTO memories(mem_id, user_id, topic, text, source, created_at, updated_at) VALUES(?,?,?,?,?,?,?)')
      .run(memId, userId, asTopic(topic), body, source, now, now);
    return rowToMemory(this.db.prepare('SELECT * FROM memories WHERE mem_id=?').get(memId) as Record<string, unknown>);
  }

  /** Update/delete only ever touch the given user's rows. */
  update(userId: string, memId: string, text: string, topic?: string, now = Date.now()): boolean {
    const body = cleanText(text);
    if (!body) return false;
    const res = topic
      ? this.db.prepare('UPDATE memories SET text=?, topic=?, updated_at=? WHERE mem_id=? AND user_id=?').run(body, asTopic(topic), now, memId, userId)
      : this.db.prepare('UPDATE memories SET text=?, updated_at=? WHERE mem_id=? AND user_id=?').run(body, now, memId, userId);
    return Number(res.changes) === 1;
  }

  delete(userId: string, memId: string): boolean {
    return Number(this.db.prepare('DELETE FROM memories WHERE mem_id=? AND user_id=?').run(memId, userId).changes) === 1;
  }

  /** Forget by id, or every memory of this user containing `text`. */
  forget(userId: string, idOrText: string): number {
    if (/^m[0-9a-f]{6}$/.test(idOrText)) return this.delete(userId, idOrText) ? 1 : 0;
    return Number(this.db.prepare('DELETE FROM memories WHERE user_id=? AND lower(text) LIKE ?').run(userId, `%${idOrText.toLowerCase()}%`).changes);
  }

  /** Apply curator ops for one user; unknown ids and cross-user ids are ignored. */
  apply(userId: string, ops: MemoryOp[], source: string, now = Date.now()): { added: number; updated: number; deleted: number; skipped: number } {
    const out = { added: 0, updated: 0, deleted: 0, skipped: 0 };
    for (const op of ops) {
      try {
        if (op.op === 'add') { this.add(userId, op.topic, op.text, source, now); out.added++; }
        else if (op.op === 'update') { if (this.update(userId, op.id, op.text, op.topic, now)) out.updated++; else out.skipped++; }
        else if (op.op === 'delete') { if (this.delete(userId, op.id)) out.deleted++; else out.skipped++; }
        else out.skipped++;
      } catch { out.skipped++; }
    }
    return out;
  }
}

/** Markdown rendering of one user's bank (for AGENTS.md and memory/MEMORY.md). */
export function renderMemory(entries: MemoryEntry[]): string {
  if (!entries.length) return '_Nothing remembered yet._';
  const parts: string[] = [];
  for (const topic of MEMORY_TOPICS) {
    const rows = entries.filter(e => e.topic === topic);
    if (!rows.length) continue;
    parts.push(`### ${TOPIC_TITLES[topic]}`);
    for (const e of rows) parts.push(`- [${e.memId}] ${e.text} _(${new Date(e.updatedAt).toISOString().slice(0, 10)})_`);
    parts.push('');
  }
  return parts.join('\n').trim();
}

export function writeMemoryFile(folder: string, entries: MemoryEntry[]): void {
  const file = join(folder, 'memory', 'MEMORY.md');
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `# Memory bank\n\n<!-- generated from the MikuDance memory store; edit via \`miku-runtime manager memory\` -->\n\n${renderMemory(entries)}\n`);
}

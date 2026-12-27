// Profiles ("principals") of manager_bot: team members, and group chats that
// are registered as one shared user. Everything per-profile in MikuDance
// (ManagerBot folder, memory, sessions, executors, routines, news delivery)
// hangs off a row here. A member is identified by Feishu union_id (stable
// across our apps; until their first DM maybe only by the contact they were
// added with); a group by its chat id.
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { openDatabaseSyncOrThrow, type DatabaseSyncLike } from '../services/sqlite-compat.js';

export type UserRole = 'admin' | 'member';
export type PrincipalKind = 'user' | 'group';
export type UserStatus = 'active' | 'suspended';

export interface DigestSettings {
  enabled: boolean;
  /** Local "HH:MM". */
  time: string;
  /** Which blocks to deliver: x, ainews, hn, papers, github. */
  blocks: string[];
}

export interface UserSettings {
  digest?: DigestSettings;
  /** Role-profile id used as this user's persona (else the bot-wide role). */
  persona?: string;
  /** Run coding sessions on this profile's own sandboxed executors (default true). */
  sandbox?: boolean;
  /** CLI used when a launch doesn't name one (default codex). */
  defaultCli?: string;
  /** Executor bot per CLI: { codex: 'local_alice_codex', … } (managed by MikuDance). */
  executors?: Record<string, string>;
  /** Groups only: member user ids buzzed for this group's watch alerts. */
  notify?: string[];
  /** Model choices: the ManagerBot conversation, and defaults for coding sessions per CLI. */
  models?: { chat?: ModelChoice; code?: Record<string, ModelChoice> };
}

export interface ModelChoice {
  model?: string;
  effort?: string;
}

export interface ManagerUser {
  userId: string;
  /** 'group': a group chat registered as one shared user. */
  kind: PrincipalKind;
  name: string;
  role: UserRole;
  status: UserStatus;
  team: string;
  /** How the admin identified them: email, phone, on_… or ou_… */
  contact: string;
  unionId?: string;
  /** open_id under the manager bot app (app-scoped). */
  openId?: string;
  dmChatId?: string;
  /** Folders their coding sessions may run in. */
  roots: string[];
  settings: UserSettings;
  createdAt: number;
  updatedAt: number;
}

export const DEFAULT_DIGEST: DigestSettings = { enabled: false, time: '09:00', blocks: ['x', 'ainews', 'hn', 'papers', 'github'] };

const SCHEMA = `
PRAGMA journal_mode=WAL;
PRAGMA busy_timeout=5000;
CREATE TABLE IF NOT EXISTS users (
  user_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  role TEXT NOT NULL,
  status TEXT NOT NULL,
  team TEXT NOT NULL DEFAULT 'default',
  contact TEXT NOT NULL,
  union_id TEXT UNIQUE,
  open_id TEXT,
  dm_chat_id TEXT UNIQUE,
  roots TEXT NOT NULL DEFAULT '[]',
  settings TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

const USER_ID_RE = /^[a-z][a-z0-9_-]{1,31}$/;

export function isValidUserId(id: string): boolean {
  return USER_ID_RE.test(id);
}

/** Root of all per-user ManagerBot folders. */
export function managerHome(): string {
  return process.env.MIKUBOT_MANAGER_HOME ?? join(homedir(), '.mikubot', 'manager');
}

/** The user's private ManagerBot folder (its session cwd, rules and memory files). */
export function userFolder(user: Pick<ManagerUser, 'team' | 'userId'>): string {
  return join(managerHome(), 'teams', user.team, 'users', user.userId);
}

/** Default workspace root for a user's coding sessions (outside the runtime state directory). */
export function defaultUserRoot(userId: string): string {
  return join(homedir(), 'work', userId);
}

function rowToUser(r: Record<string, unknown>): ManagerUser {
  const parse = <T>(v: unknown, fallback: T): T => { try { return v ? JSON.parse(String(v)) as T : fallback; } catch { return fallback; } };
  return {
    userId: String(r.user_id),
    kind: String(r.kind ?? 'user') === 'group' ? 'group' : 'user',
    name: String(r.name),
    role: String(r.role) === 'admin' ? 'admin' : 'member',
    status: String(r.status) === 'suspended' ? 'suspended' : 'active',
    team: String(r.team ?? 'default'),
    contact: String(r.contact),
    unionId: r.union_id ? String(r.union_id) : undefined,
    openId: r.open_id ? String(r.open_id) : undefined,
    dmChatId: r.dm_chat_id ? String(r.dm_chat_id) : undefined,
    roots: parse<string[]>(r.roots, []),
    settings: parse<UserSettings>(r.settings, {}),
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
}

export class UserStore {
  readonly db: DatabaseSyncLike;

  constructor(readonly path: string) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = openDatabaseSyncOrThrow(path);
    this.db.exec(SCHEMA);
    try { this.db.exec(`ALTER TABLE users ADD COLUMN kind TEXT NOT NULL DEFAULT 'user'`); } catch { /* already migrated */ }
    this.db.exec(`CREATE TABLE IF NOT EXISTS pending_chats (chat_id TEXT PRIMARY KEY, name TEXT, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL)`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS manager_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
  }

  close(): void { this.db.close(); }

  /** Team-wide settings (JSON values), e.g. the models members may pick. */
  getSetting<T>(key: string): T | undefined {
    const r = this.db.prepare('SELECT value FROM manager_settings WHERE key=?').get(key) as { value?: string } | undefined;
    return r?.value === undefined ? undefined : JSON.parse(r.value) as T;
  }

  setSetting(key: string, value: unknown): void {
    if (value === undefined) this.db.prepare('DELETE FROM manager_settings WHERE key=?').run(key);
    else this.db.prepare('INSERT OR REPLACE INTO manager_settings(key, value) VALUES(?,?)').run(key, JSON.stringify(value));
  }

  /** Register a group chat as one shared user. */
  addGroup(input: { groupId: string; chatId: string; name?: string; team?: string; roots?: string[]; now?: number }): ManagerUser {
    if (!/^oc_[A-Za-z0-9_-]+$/.test(input.chatId)) throw new Error('--chat must be a Feishu chat id (oc_…)');
    if (this.byChat(input.chatId)) throw new Error(`chat ${input.chatId} is already registered`);
    const u = this.add({ userId: input.groupId, name: input.name, contact: input.chatId, team: input.team, roots: input.roots, now: input.now });
    this.db.prepare(`UPDATE users SET kind='group', dm_chat_id=? WHERE user_id=?`).run(input.chatId, input.groupId);
    this.db.prepare('DELETE FROM pending_chats WHERE chat_id=?').run(input.chatId);
    return this.get(u.userId)!;
  }

  /** Remember a group chat that tried to use ManagerBot before being registered. */
  notePendingChat(chatId: string, name: string | undefined, now = Date.now()): void {
    this.db.prepare(`INSERT INTO pending_chats(chat_id, name, first_seen, last_seen) VALUES(?,?,?,?)
      ON CONFLICT(chat_id) DO UPDATE SET name=COALESCE(excluded.name, pending_chats.name), last_seen=excluded.last_seen`).run(chatId, name ?? null, now, now);
  }

  pendingChats(): Array<{ chatId: string; name?: string; firstSeen: number; lastSeen: number }> {
    return (this.db.prepare('SELECT * FROM pending_chats ORDER BY last_seen DESC').all() as Array<Record<string, unknown>>)
      .map(r => ({ chatId: String(r.chat_id), name: r.name ? String(r.name) : undefined, firstSeen: Number(r.first_seen), lastSeen: Number(r.last_seen) }));
  }

  /** Profile owning a given executor bot. */
  byExecutor(larkAppId: string): ManagerUser | undefined {
    return this.list().find(u => Object.values(u.settings.executors ?? {}).includes(larkAppId));
  }

  add(input: { userId: string; name?: string; contact: string; role?: UserRole; team?: string; roots?: string[]; now?: number }): ManagerUser {
    if (!isValidUserId(input.userId)) throw new Error(`user id must match ${USER_ID_RE} (e.g. alice, bob_li)`);
    if (!input.contact.trim()) throw new Error('contact (email, phone, on_… or ou_…) is required');
    if (this.get(input.userId)) throw new Error(`user ${input.userId} already exists`);
    const now = input.now ?? Date.now();
    const contact = input.contact.trim();
    const unionId = contact.startsWith('on_') ? contact : null;
    this.db.prepare(`INSERT INTO users(user_id, name, role, status, team, contact, union_id, roots, settings, created_at, updated_at)
      VALUES(?,?,?,'active',?,?,?,?,?,?,?)`)
      .run(input.userId, input.name?.trim() || input.userId, input.role ?? 'member', input.team ?? 'default', contact, unionId,
        JSON.stringify((input.roots?.length ? input.roots : [defaultUserRoot(input.userId)]).map(p => resolve(p))),
        JSON.stringify({ digest: DEFAULT_DIGEST }), now, now);
    return this.get(input.userId)!;
  }

  get(userId: string): ManagerUser | undefined {
    const r = this.db.prepare('SELECT * FROM users WHERE user_id=?').get(userId) as Record<string, unknown> | undefined;
    return r ? rowToUser(r) : undefined;
  }

  list(): ManagerUser[] {
    return (this.db.prepare('SELECT * FROM users ORDER BY created_at').all() as Array<Record<string, unknown>>).map(rowToUser);
  }

  byChat(chatId: string): ManagerUser | undefined {
    const r = this.db.prepare('SELECT * FROM users WHERE dm_chat_id=?').get(chatId) as Record<string, unknown> | undefined;
    return r ? rowToUser(r) : undefined;
  }

  /** Match a Feishu sender by union_id, else by the manager-app open_id. */
  matchSender(sender: { unionId?: string; openId?: string }): ManagerUser | undefined {
    if (sender.unionId) {
      const r = this.db.prepare(`SELECT * FROM users WHERE kind='user' AND union_id=?`).get(sender.unionId) as Record<string, unknown> | undefined;
      if (r) return rowToUser(r);
    }
    if (sender.openId) {
      const r = this.db.prepare(`SELECT * FROM users WHERE kind='user' AND (open_id=? OR contact=?)`).get(sender.openId, sender.openId) as Record<string, unknown> | undefined;
      if (r) return rowToUser(r);
    }
    return undefined;
  }

  /** Members added by email/phone whose Feishu identity isn't known yet. */
  unresolved(): ManagerUser[] {
    return this.list().filter(u => u.kind === 'user' && !u.openId && !u.unionId);
  }

  /** Record identity facts learned from a Feishu event (first DM etc). */
  bindIdentity(userId: string, ids: { unionId?: string; openId?: string; dmChatId?: string }, now = Date.now()): ManagerUser {
    const u = this.get(userId);
    if (!u) throw new Error(`unknown user ${userId}`);
    // A DM chat belongs to exactly one user: detach it from anyone else first.
    if (ids.dmChatId && ids.dmChatId !== u.dmChatId) {
      this.db.prepare('UPDATE users SET dm_chat_id=NULL WHERE dm_chat_id=? AND user_id!=?').run(ids.dmChatId, userId);
    }
    this.db.prepare(`UPDATE users SET union_id=COALESCE(?, union_id), open_id=COALESCE(?, open_id), dm_chat_id=COALESCE(?, dm_chat_id), updated_at=? WHERE user_id=?`)
      .run(ids.unionId ?? null, ids.openId ?? null, ids.dmChatId ?? null, now, userId);
    return this.get(userId)!;
  }

  update(userId: string, patch: Partial<Pick<ManagerUser, 'name' | 'role' | 'status' | 'roots' | 'settings'>>, now = Date.now()): ManagerUser {
    const u = this.get(userId);
    if (!u) throw new Error(`unknown user ${userId}`);
    const next = { ...u, ...patch };
    this.db.prepare('UPDATE users SET name=?, role=?, status=?, roots=?, settings=?, updated_at=? WHERE user_id=?')
      .run(next.name, next.role, next.status, JSON.stringify(next.roots.map(p => resolve(p))), JSON.stringify(next.settings), now, userId);
    return this.get(userId)!;
  }

  remove(userId: string): boolean {
    return Number(this.db.prepare('DELETE FROM users WHERE user_id=?').run(userId).changes) === 1;
  }
}

/** True when `path` is inside one of `roots` (both already real paths). */
export function isInsideRoots(path: string, roots: string[]): boolean {
  return roots.some(root => path === root || path.startsWith(root.endsWith('/') ? root : `${root}/`));
}

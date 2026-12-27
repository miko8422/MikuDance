// manager_bot session registry ("memory bank"): every miku-runtime session the
// manager has observed, grouped by project and working folder. It is fed only by
// daemon digests and explicit manager actions (launch/close), and keeps a
// session's last known request/reply after miku-runtime itself has cleared or deleted
// it. The manager's own chat never lands here — small tasks leave no trace.
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { openDatabaseSyncOrThrow, type DatabaseSyncLike } from '../services/sqlite-compat.js';
import type { SessionDigest } from './digest.js';

export interface RegistrySession {
  sessionId: string;
  larkAppId: string;
  cliId?: string;
  cwd?: string;
  project?: string;
  title?: string;
  originalTask?: string;
  launchedBy?: string;
  /** Team member the session belongs to (unset: not launched through the manager). */
  ownerUser?: string;
  alive: boolean;
  runtime?: string;
  createdAt?: number;
  lastActivityAt?: number;
  closedAt?: number;
  latestRequest?: string;
  latestRequestAt?: number;
  latestReply?: string;
  latestReplyAt?: number;
  todos?: { done: number; total: number; current?: string };
  attention?: string;
  /** Gone from MikuBot Runtime's own store (deleted) while its daemon was online. */
  missing: boolean;
  observedAt: number;
}

export type WatchStatus = 'active' | 'fired' | 'cancelled';
/** Why a watch fired: the session finished a turn, closed/vanished, or asked for the user. */
export type WatchFireKind = 'done' | 'closed' | 'needs_you';

export interface Watch {
  watchId: string;
  sessionId: string;
  managerAppId: string;
  chatId: string;
  note?: string;
  createdAt: number;
  baselineReplyAt: number;
  status: WatchStatus;
  firedAt?: number;
  firedKind?: WatchFireKind;
  delivery?: string;
  /** Team member who set the watch (receives the alert). */
  userId?: string;
}

function rowToWatch(r: Record<string, unknown>): Watch {
  return {
    watchId: String(r.watch_id),
    sessionId: String(r.session_id),
    managerAppId: String(r.manager_app_id),
    chatId: String(r.chat_id),
    note: str(r.note),
    createdAt: Number(r.created_at),
    baselineReplyAt: Number(r.baseline_reply_at ?? 0),
    status: String(r.status) as WatchStatus,
    firedAt: num(r.fired_at),
    firedKind: str(r.fired_kind) as WatchFireKind | undefined,
    delivery: str(r.delivery),
    userId: str(r.user_id),
  };
}

export interface ListFilter {
  /** Only sessions owned by this team member. */
  owner?: string;
  project?: string;
  cwd?: string;
  alive?: boolean;
  /** Only closed sessions closed after this epoch ms (alive ones always pass). */
  closedSince?: number;
  limit?: number;
}

const SCHEMA = `
PRAGMA journal_mode=WAL;
PRAGMA busy_timeout=5000;
CREATE TABLE IF NOT EXISTS project_aliases (alias TEXT PRIMARY KEY, project TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS workspaces (
  cwd TEXT PRIMARY KEY, project TEXT NOT NULL, repo_root TEXT, explicit INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY,
  lark_app_id TEXT NOT NULL,
  cli_id TEXT, cwd TEXT, project TEXT, title TEXT,
  original_task TEXT, launched_by TEXT,
  alive INTEGER NOT NULL, runtime TEXT,
  created_at INTEGER, last_activity_at INTEGER, closed_at INTEGER,
  latest_request TEXT, latest_request_at INTEGER,
  latest_reply TEXT, latest_reply_at INTEGER,
  todos TEXT, attention TEXT,
  missing INTEGER NOT NULL DEFAULT 0,
  observed_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_project_idx ON sessions(project);
CREATE INDEX IF NOT EXISTS sessions_cwd_idx ON sessions(cwd);
CREATE TABLE IF NOT EXISTS watches (
  watch_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  manager_app_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  note TEXT,
  created_at INTEGER NOT NULL,
  baseline_reply_at INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  fired_at INTEGER, fired_kind TEXT,
  delivery TEXT
);
CREATE INDEX IF NOT EXISTS watches_status_idx ON watches(status);
`;

export function defaultRegistryPath(dataDir: string): string {
  return join(dataDir, 'manager', 'registry.sqlite');
}

/** Nearest ancestor containing `.git` (dir or worktree file), if any. */
export function findRepoRoot(cwd: string): string | undefined {
  let dir = resolve(cwd);
  for (;;) {
    if (existsSync(join(dir, '.git'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

function num(v: unknown): number | undefined {
  return v === null || v === undefined ? undefined : Number(v);
}
function str(v: unknown): string | undefined {
  return v === null || v === undefined ? undefined : String(v);
}

function rowToSession(r: Record<string, unknown>): RegistrySession {
  let todos: RegistrySession['todos'];
  try { todos = r.todos ? JSON.parse(String(r.todos)) : undefined; } catch { todos = undefined; }
  return {
    sessionId: String(r.session_id),
    larkAppId: String(r.lark_app_id),
    cliId: str(r.cli_id),
    cwd: str(r.cwd),
    project: str(r.project),
    title: str(r.title),
    originalTask: str(r.original_task),
    launchedBy: str(r.launched_by),
    ownerUser: str(r.owner_user),
    alive: Number(r.alive) === 1,
    runtime: str(r.runtime),
    createdAt: num(r.created_at),
    lastActivityAt: num(r.last_activity_at),
    closedAt: num(r.closed_at),
    latestRequest: str(r.latest_request),
    latestRequestAt: num(r.latest_request_at),
    latestReply: str(r.latest_reply),
    latestReplyAt: num(r.latest_reply_at),
    todos,
    attention: str(r.attention),
    missing: Number(r.missing) === 1,
    observedAt: Number(r.observed_at),
  };
}

export class ManagerRegistry {
  readonly db: DatabaseSyncLike;

  constructor(readonly path: string) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = openDatabaseSyncOrThrow(path);
    this.db.exec(SCHEMA);
    // Multi-user columns (added after v1; ignore "duplicate column").
    for (const ddl of ['ALTER TABLE sessions ADD COLUMN owner_user TEXT', 'ALTER TABLE watches ADD COLUMN user_id TEXT']) {
      try { this.db.exec(ddl); } catch { /* already migrated */ }
    }
    this.db.exec(`CREATE TABLE IF NOT EXISTS audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, actor TEXT NOT NULL,
      action TEXT NOT NULL, target TEXT, detail TEXT, ok INTEGER NOT NULL)`);
  }

  close(): void { this.db.close(); }

  // ─── projects ──────────────────────────────────────────────────────────────

  /** Project for a folder: explicit mapping on it or an ancestor, else its git
   *  repo's folder name, else the folder's own name. */
  resolveProject(cwd: string): { project: string; repoRoot?: string } {
    const abs = resolve(cwd);
    for (let dir = abs; ; dir = dirname(dir)) {
      const hit = this.db.prepare('SELECT project FROM workspaces WHERE cwd=? AND explicit=1').get(dir) as { project?: string } | undefined;
      if (hit?.project) return { project: hit.project, repoRoot: findRepoRoot(abs) };
      if (dirname(dir) === dir) break;
    }
    const cached = this.db.prepare('SELECT project, repo_root FROM workspaces WHERE cwd=?').get(abs) as { project?: string; repo_root?: string } | undefined;
    if (cached?.project) return { project: cached.project, repoRoot: cached.repo_root ?? undefined };
    const repoRoot = findRepoRoot(abs);
    const project = basename(repoRoot ?? abs) || abs;
    this.db.prepare('INSERT OR IGNORE INTO workspaces(cwd, project, repo_root, explicit) VALUES(?,?,?,0)').run(abs, project, repoRoot ?? null);
    return { project, repoRoot };
  }

  /** Pin a folder (and everything under it) to a project name. */
  setProject(cwd: string, project: string): void {
    const abs = resolve(cwd);
    this.db.prepare(`INSERT INTO workspaces(cwd, project, repo_root, explicit) VALUES(?,?,?,1)
      ON CONFLICT(cwd) DO UPDATE SET project=excluded.project, explicit=1`).run(abs, project, findRepoRoot(abs) ?? null);
    this.db.prepare(`UPDATE sessions SET project=? WHERE cwd=? OR cwd LIKE ?`).run(project, abs, `${abs}/%`);
    this.db.prepare(`UPDATE workspaces SET project=? WHERE explicit=0 AND (cwd=? OR cwd LIKE ?)`).run(project, abs, `${abs}/%`);
  }

  addAlias(project: string, alias: string): void {
    this.db.prepare('INSERT OR REPLACE INTO project_aliases(alias, project) VALUES(?,?)').run(alias.trim().toLowerCase(), project);
  }

  /** Map a user-supplied project name or alias to the stored project name. */
  canonicalProject(name: string): string | undefined {
    const key = name.trim().toLowerCase();
    if (!key) return undefined;
    const alias = this.db.prepare('SELECT project FROM project_aliases WHERE alias=?').get(key) as { project?: string } | undefined;
    if (alias?.project) return alias.project;
    const exact = this.db.prepare('SELECT DISTINCT project FROM sessions WHERE lower(project)=? UNION SELECT DISTINCT project FROM workspaces WHERE lower(project)=?').get(key, key) as { project?: string } | undefined;
    return exact?.project;
  }

  listProjects(owner?: string): Array<{ project: string; aliases: string[]; folders: string[]; alive: number; closed: number; lastActivityAt?: number }> {
    const scope = owner ? ' AND owner_user=?' : '';
    const rows = this.db.prepare(`SELECT project,
        SUM(CASE WHEN alive=1 THEN 1 ELSE 0 END) AS alive,
        SUM(CASE WHEN alive=0 THEN 1 ELSE 0 END) AS closed,
        MAX(last_activity_at) AS last
      FROM sessions WHERE project IS NOT NULL AND missing=0${scope} GROUP BY project ORDER BY last DESC`).all(...(owner ? [owner] : [])) as Array<Record<string, unknown>>;
    return rows.map(r => {
      const project = String(r.project);
      const aliases = (this.db.prepare('SELECT alias FROM project_aliases WHERE project=? ORDER BY alias').all(project) as Array<{ alias: string }>).map(a => a.alias);
      const folders = (this.db.prepare(`SELECT DISTINCT cwd FROM sessions WHERE project=? AND cwd IS NOT NULL${scope} ORDER BY cwd`).all(project, ...(owner ? [owner] : [])) as Array<{ cwd: string }>).map(f => f.cwd);
      return { project, aliases, folders, alive: Number(r.alive), closed: Number(r.closed), lastActivityAt: num(r.last) };
    });
  }

  // ─── sessions ──────────────────────────────────────────────────────────────

  /** Record a session the manager just launched, before the first digest sees it. */
  recordLaunch(input: { sessionId: string; larkAppId: string; cliId?: string; cwd: string; title?: string; task: string; launchedBy: string; ownerUser?: string; now?: number }): void {
    const now = input.now ?? Date.now();
    const { project } = this.resolveProject(input.cwd);
    this.db.prepare(`INSERT INTO sessions(session_id, lark_app_id, cli_id, cwd, project, title, original_task, launched_by,
        alive, runtime, created_at, last_activity_at, latest_request, latest_request_at, observed_at)
      VALUES(?,?,?,?,?,?,?,?,1,'starting',?,?,?,?,?)
      ON CONFLICT(session_id) DO UPDATE SET original_task=excluded.original_task, launched_by=excluded.launched_by,
        title=COALESCE(excluded.title, sessions.title)`)
      .run(input.sessionId, input.larkAppId, input.cliId ?? null, resolve(input.cwd), project, input.title ?? null,
        input.task, input.launchedBy, now, now, input.task, now, now);
    if (input.ownerUser) this.db.prepare('UPDATE sessions SET owner_user=? WHERE session_id=?').run(input.ownerUser, input.sessionId);
  }

  /**
   * Merge one daemon's digest. Rows of this daemon that the digest no longer
   * mentions were deleted from miku-runtime: keep them, flagged missing (closed rows
   * beyond the digest's recent-closed window are left untouched).
   */
  applyDigest(larkAppId: string, digests: SessionDigest[], observedAt = Date.now(), owner?: string): { upserted: number; missing: number } {
    const seen = new Set<string>();
    let upserted = 0;
    for (const d of digests) {
      if (d.larkAppId !== larkAppId) continue;
      seen.add(d.sessionId);
      const project = d.workingDir ? this.resolveProject(d.workingDir).project : null;
      const prior = this.db.prepare('SELECT latest_request_at, latest_reply_at FROM sessions WHERE session_id=?').get(d.sessionId) as Record<string, unknown> | undefined;
      // Never let an older (or cleared) snapshot overwrite a newer one.
      const newerRequest = !!d.latestUserText && (d.latestUserAt ?? 0) >= (num(prior?.latest_request_at) ?? 0);
      const newerReply = !!d.latestReplyText && (d.latestReplyAt ?? 0) >= (num(prior?.latest_reply_at) ?? 0);
      this.db.prepare(`INSERT INTO sessions(session_id, lark_app_id, cli_id, cwd, project, title, original_task,
          alive, runtime, created_at, last_activity_at, closed_at,
          latest_request, latest_request_at, latest_reply, latest_reply_at, todos, attention, missing, observed_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?)
        ON CONFLICT(session_id) DO UPDATE SET
          cli_id=COALESCE(excluded.cli_id, sessions.cli_id),
          cwd=COALESCE(excluded.cwd, sessions.cwd),
          project=COALESCE(excluded.project, sessions.project),
          title=COALESCE(excluded.title, sessions.title),
          original_task=COALESCE(sessions.original_task, excluded.original_task),
          alive=excluded.alive, runtime=excluded.runtime,
          created_at=COALESCE(sessions.created_at, excluded.created_at),
          last_activity_at=MAX(COALESCE(excluded.last_activity_at, 0), COALESCE(sessions.last_activity_at, 0)),
          closed_at=excluded.closed_at,
          latest_request=CASE WHEN ? THEN excluded.latest_request ELSE sessions.latest_request END,
          latest_request_at=CASE WHEN ? THEN excluded.latest_request_at ELSE sessions.latest_request_at END,
          latest_reply=CASE WHEN ? THEN excluded.latest_reply ELSE sessions.latest_reply END,
          latest_reply_at=CASE WHEN ? THEN excluded.latest_reply_at ELSE sessions.latest_reply_at END,
          todos=CASE WHEN excluded.alive=1 THEN excluded.todos ELSE sessions.todos END,
          attention=CASE WHEN excluded.alive=1 THEN excluded.attention ELSE NULL END,
          missing=0, observed_at=excluded.observed_at`)
        .run(
          d.sessionId, d.larkAppId, d.cliId ?? null, d.workingDir ?? null, project, d.title ?? null, d.firstUserText ?? null,
          d.alive ? 1 : 0, d.runtime, d.createdAt ?? null, d.lastActivityAt ?? null, d.closedAt ?? null,
          d.latestUserText ?? null, d.latestUserAt ?? null, d.latestReplyText ?? null, d.latestReplyAt ?? null,
          d.todos ? JSON.stringify(d.todos) : null, d.attention ?? null, observedAt,
          newerRequest ? 1 : 0, newerRequest ? 1 : 0, newerReply ? 1 : 0, newerReply ? 1 : 0,
        );
      upserted++;
    }
    // Sessions on a profile's own executor belong to that profile.
    if (owner) this.db.prepare('UPDATE sessions SET owner_user=? WHERE lark_app_id=? AND owner_user IS NULL').run(owner, larkAppId);
    const oldestClosedInDigest = Math.min(...digests.filter(d => !d.alive && d.closedAt).map(d => d.closedAt!), Number.POSITIVE_INFINITY);
    const known = this.db.prepare('SELECT session_id, alive, closed_at FROM sessions WHERE lark_app_id=? AND missing=0').all(larkAppId) as Array<Record<string, unknown>>;
    let missing = 0;
    for (const r of known) {
      if (seen.has(String(r.session_id))) continue;
      const wasAlive = Number(r.alive) === 1;
      // A closed row older than the digest window simply fell out of it.
      if (!wasAlive && (num(r.closed_at) ?? 0) < oldestClosedInDigest && Number.isFinite(oldestClosedInDigest)) continue;
      this.db.prepare(`UPDATE sessions SET missing=1, alive=0, runtime='deleted', closed_at=COALESCE(closed_at, ?), observed_at=? WHERE session_id=?`)
        .run(observedAt, observedAt, String(r.session_id));
      missing++;
    }
    return { upserted, missing };
  }

  markClosed(sessionId: string, now = Date.now()): void {
    this.db.prepare(`UPDATE sessions SET alive=0, runtime='closed', closed_at=COALESCE(closed_at, ?), attention=NULL, observed_at=? WHERE session_id=?`).run(now, now, sessionId);
  }

  get(sessionId: string): RegistrySession | undefined {
    const r = this.db.prepare('SELECT * FROM sessions WHERE session_id=?').get(sessionId) as Record<string, unknown> | undefined;
    return r ? rowToSession(r) : undefined;
  }

  list(filter: ListFilter = {}): RegistrySession[] {
    const where: string[] = ['missing=0'];
    const params: unknown[] = [];
    if (filter.owner) {
      where.push('owner_user=?');
      params.push(filter.owner);
    }
    if (filter.project) {
      const canonical = this.canonicalProject(filter.project) ?? filter.project;
      where.push('lower(project)=lower(?)');
      params.push(canonical);
    }
    if (filter.cwd) {
      const abs = resolve(filter.cwd);
      where.push('(cwd=? OR cwd LIKE ?)');
      params.push(abs, `${abs}/%`);
    }
    if (filter.alive === true) where.push('alive=1');
    if (filter.alive === false) where.push('alive=0');
    if (filter.closedSince !== undefined) {
      where.push('(alive=1 OR COALESCE(closed_at, 0) >= ?)');
      params.push(filter.closedSince);
    }
    const limit = Math.max(1, Math.min(1000, Math.floor(filter.limit ?? 200)));
    const rows = this.db.prepare(`SELECT * FROM sessions WHERE ${where.join(' AND ')}
      ORDER BY alive DESC, COALESCE(last_activity_at, created_at, 0) DESC LIMIT ?`).all(...params, limit) as Array<Record<string, unknown>>;
    return rows.map(rowToSession);
  }

  // ─── audit ─────────────────────────────────────────────────────────────────

  audit(actor: string, action: string, target?: string, detail?: string, ok = true, now = Date.now()): void {
    this.db.prepare('INSERT INTO audit(at, actor, action, target, detail, ok) VALUES(?,?,?,?,?,?)')
      .run(now, actor, action, target ?? null, detail ? detail.slice(0, 500) : null, ok ? 1 : 0);
  }

  auditLog(filter: { actor?: string; limit?: number } = {}): Array<{ at: number; actor: string; action: string; target?: string; detail?: string; ok: boolean }> {
    const limit = Math.max(1, Math.min(500, filter.limit ?? 50));
    const rows = (filter.actor
      ? this.db.prepare('SELECT * FROM audit WHERE actor=? ORDER BY id DESC LIMIT ?').all(filter.actor, limit)
      : this.db.prepare('SELECT * FROM audit ORDER BY id DESC LIMIT ?').all(limit)) as Array<Record<string, unknown>>;
    return rows.map(r => ({ at: Number(r.at), actor: String(r.actor), action: String(r.action), target: str(r.target), detail: str(r.detail), ok: Number(r.ok) === 1 }));
  }

  // ─── watches ───────────────────────────────────────────────────────────────

  /** One active watch per session: re-watching refreshes the note and the
   *  baseline (only turns finished after this moment count). */
  addWatch(input: { watchId: string; sessionId: string; managerAppId: string; chatId: string; note?: string; userId?: string; now?: number }): Watch {
    const now = input.now ?? Date.now();
    const baseline = this.get(input.sessionId)?.latestReplyAt ?? 0;
    this.db.prepare(`UPDATE watches SET status='cancelled' WHERE session_id=? AND status='active'`).run(input.sessionId);
    this.db.prepare(`INSERT INTO watches(watch_id, session_id, manager_app_id, chat_id, note, created_at, baseline_reply_at, status)
      VALUES(?,?,?,?,?,?,?,'active')`).run(input.watchId, input.sessionId, input.managerAppId, input.chatId, input.note ?? null, now, baseline);
    if (input.userId) this.db.prepare('UPDATE watches SET user_id=? WHERE watch_id=?').run(input.userId, input.watchId);
    return this.listWatches('active').find(w => w.watchId === input.watchId)!;
  }

  cancelWatch(sessionId: string): number {
    return Number(this.db.prepare(`UPDATE watches SET status='cancelled' WHERE session_id=? AND status='active'`).run(sessionId).changes);
  }

  listWatches(status?: WatchStatus): Watch[] {
    const rows = (status
      ? this.db.prepare('SELECT * FROM watches WHERE status=? ORDER BY created_at').all(status)
      : this.db.prepare('SELECT * FROM watches ORDER BY created_at DESC LIMIT 200').all()) as Array<Record<string, unknown>>;
    return rows.map(rowToWatch);
  }

  /** Conditional transition active → fired; false if another tick won. */
  markWatchFired(watchId: string, kind: WatchFireKind, now = Date.now()): boolean {
    return Number(this.db.prepare(`UPDATE watches SET status='fired', fired_at=?, fired_kind=? WHERE watch_id=? AND status='active'`)
      .run(now, kind, watchId).changes) === 1;
  }

  setWatchDelivery(watchId: string, delivery: string): void {
    this.db.prepare('UPDATE watches SET delivery=? WHERE watch_id=?').run(delivery, watchId);
  }

  /** Resolve a user/agent reference: session-id prefix, else a unique
   *  title/task substring among recent sessions. */
  find(ref: string, owner?: string): { match?: RegistrySession; candidates: RegistrySession[] } {
    const key = ref.trim();
    if (!key) return { candidates: [] };
    // When scoped to a user, other users' sessions are invisible.
    const scope = owner ? ' AND owner_user=?' : '';
    const scopeArgs = owner ? [owner] : [];
    if (/^[0-9a-f-]{6,}$/i.test(key)) {
      const rows = (this.db.prepare(`SELECT * FROM sessions WHERE session_id LIKE ?${scope} ORDER BY alive DESC LIMIT 10`).all(`${key.toLowerCase()}%`, ...scopeArgs) as Array<Record<string, unknown>>).map(rowToSession);
      if (rows.length === 1) return { match: rows[0], candidates: rows };
      if (rows.length > 1) return { candidates: rows };
    }
    const like = `%${key.toLowerCase()}%`;
    const rows = (this.db.prepare(`SELECT * FROM sessions WHERE missing=0 AND (lower(COALESCE(title,'')) LIKE ? OR lower(COALESCE(original_task,'')) LIKE ?)${scope}
      ORDER BY alive DESC, COALESCE(last_activity_at, 0) DESC LIMIT 10`).all(like, like, ...scopeArgs) as Array<Record<string, unknown>>).map(rowToSession);
    const alive = rows.filter(r => r.alive);
    if (alive.length === 1) return { match: alive[0], candidates: rows };
    if (rows.length === 1) return { match: rows[0], candidates: rows };
    return { candidates: rows };
  }
}

/** True when `path` is an existing directory. */
export function isDirectory(path: string): boolean {
  try { return statSync(path).isDirectory(); } catch { return false; }
}

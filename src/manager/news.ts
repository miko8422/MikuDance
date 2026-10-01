// News archive for manager_bot: every tweet the X digest or an ad-hoc search
// has returned, which daily runs selected which tweets, and which tweets were
// actually delivered to the user. "Posted" is recorded only after the brief is
// sent, so a failed delivery is retried by the next run instead of lost.
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { openDatabaseSyncOrThrow, type DatabaseSyncLike } from '../services/sqlite-compat.js';

export interface NewsPost {
  id: string;
  author: string;
  created_at: string;
  text: string;
  url: string;
  metrics?: { like_count?: number; retweet_count?: number; reply_count?: number; quote_count?: number };
  sources?: string[];
  matched_topics?: string[];
  links?: string[];
  quote?: { author: string; text: string; url: string };
  link_preview?: { title: string; description: string };
}

export interface DigestFile {
  collected_at: string;
  search: NewsPost[];
  accounts: NewsPost[];
  selected_ids: string[];
  notices?: string[];
}

export interface StoredTweet extends NewsPost {
  firstSeenAt: number;
  postedAt?: number;
}

const SCHEMA = `
PRAGMA journal_mode=WAL;
PRAGMA busy_timeout=5000;
CREATE TABLE IF NOT EXISTS tweets (
  tweet_id TEXT PRIMARY KEY,
  author TEXT NOT NULL,
  created_at TEXT NOT NULL,
  text TEXT NOT NULL,
  url TEXT NOT NULL,
  body TEXT NOT NULL,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS tweets_created_idx ON tweets(created_at);
CREATE TABLE IF NOT EXISTS tweet_sources (tweet_id TEXT NOT NULL, source TEXT NOT NULL, PRIMARY KEY (tweet_id, source));
CREATE TABLE IF NOT EXISTS tweet_topics (tweet_id TEXT NOT NULL, topic TEXT NOT NULL, PRIMARY KEY (tweet_id, topic));
CREATE TABLE IF NOT EXISTS runs (
  run_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  label TEXT,
  collected_at TEXT,
  created_at INTEGER NOT NULL,
  notices TEXT,
  posted_at INTEGER,
  posted_message TEXT
);
CREATE TABLE IF NOT EXISTS run_items (
  run_id TEXT NOT NULL, tweet_id TEXT NOT NULL, section TEXT NOT NULL, selected INTEGER NOT NULL,
  PRIMARY KEY (run_id, tweet_id)
);
CREATE TABLE IF NOT EXISTS posted (tweet_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, posted_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

export function defaultNewsPath(dataDir: string): string {
  return join(dataDir, 'manager', 'news.sqlite');
}

function rowToTweet(r: Record<string, unknown>): StoredTweet {
  const body = JSON.parse(String(r.body)) as NewsPost;
  return {
    ...body,
    firstSeenAt: Number(r.first_seen_at),
    postedAt: r.posted_at === null || r.posted_at === undefined ? undefined : Number(r.posted_at),
  };
}

export class NewsStore {
  readonly db: DatabaseSyncLike;

  constructor(readonly path: string) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = openDatabaseSyncOrThrow(path);
    this.db.exec(SCHEMA);
  }

  close(): void { this.db.close(); }

  getSetting(key: string): string | undefined {
    const r = this.db.prepare('SELECT value FROM settings WHERE key=?').get(key) as { value?: string } | undefined;
    return r?.value;
  }

  setSetting(key: string, value: string): void {
    this.db.prepare('INSERT OR REPLACE INTO settings(key, value) VALUES(?,?)').run(key, value);
  }

  upsertTweet(post: NewsPost, now = Date.now()): void {
    this.db.prepare(`INSERT INTO tweets(tweet_id, author, created_at, text, url, body, first_seen_at, last_seen_at)
      VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(tweet_id) DO UPDATE SET text=excluded.text, body=excluded.body, last_seen_at=excluded.last_seen_at`)
      .run(post.id, post.author, post.created_at, post.text, post.url, JSON.stringify(post), now, now);
    for (const source of post.sources ?? []) this.db.prepare('INSERT OR IGNORE INTO tweet_sources VALUES(?,?)').run(post.id, source);
    for (const topic of post.matched_topics ?? []) this.db.prepare('INSERT OR IGNORE INTO tweet_topics VALUES(?,?)').run(post.id, topic);
  }

  /** Record a daily digest file as a run. Re-ingesting the same run id is a no-op. */
  ingestDigest(runId: string, label: string, file: DigestFile, now = Date.now()): { total: number; selected: number } {
    const exists = this.db.prepare('SELECT 1 FROM runs WHERE run_id=?').get(runId);
    const selected = new Set(file.selected_ids.map(String));
    if (!exists) {
      this.db.prepare('INSERT INTO runs(run_id, kind, label, collected_at, created_at, notices) VALUES(?,?,?,?,?,?)')
        .run(runId, 'daily', label, file.collected_at, now, JSON.stringify(file.notices ?? []));
    }
    let total = 0;
    for (const [section, posts] of [['search', file.search], ['accounts', file.accounts]] as const) {
      for (const post of posts) {
        this.upsertTweet(post, now);
        this.db.prepare('INSERT OR IGNORE INTO run_items(run_id, tweet_id, section, selected) VALUES(?,?,?,?)')
          .run(runId, post.id, section, selected.has(post.id) ? 1 : 0);
        total++;
      }
    }
    return { total, selected: selected.size };
  }

  /** Tweets of an ad-hoc search, archived so later lookups can stay local. */
  ingestSearch(posts: NewsPost[], now = Date.now()): void {
    for (const post of posts) this.upsertTweet(post, now);
  }

  /** Selected tweets of a run that have never been delivered (by any run). */
  unposted(runId: string): Array<StoredTweet & { section: string }> {
    const rows = this.db.prepare(`SELECT t.*, i.section, p.posted_at FROM run_items i
        JOIN tweets t ON t.tweet_id=i.tweet_id
        LEFT JOIN posted p ON p.tweet_id=i.tweet_id
      WHERE i.run_id=? AND i.selected=1 AND p.tweet_id IS NULL
      ORDER BY i.section, t.created_at DESC`).all(runId) as Array<Record<string, unknown>>;
    return rows.map(r => ({ ...rowToTweet(r), section: String(r.section) }));
  }

  /** Earlier daily runs whose brief was never marked as sent. */
  pendingRuns(exceptRunId?: string): Array<{ runId: string; label: string; createdAt: number }> {
    return (this.db.prepare(`SELECT run_id, label, created_at FROM runs WHERE kind='daily' AND posted_at IS NULL AND run_id != ?
      ORDER BY created_at DESC LIMIT 5`).all(exceptRunId ?? '') as Array<Record<string, unknown>>)
      .map(r => ({ runId: String(r.run_id), label: String(r.label ?? ''), createdAt: Number(r.created_at) }));
  }

  /** The brief for this run was sent: its selected tweets count as delivered. */
  markPosted(runId: string, messageId?: string, now = Date.now()): number {
    const run = this.db.prepare('SELECT run_id FROM runs WHERE run_id=?').get(runId);
    if (!run) throw new Error(`unknown run ${runId}`);
    const ids = (this.db.prepare('SELECT tweet_id FROM run_items WHERE run_id=? AND selected=1').all(runId) as Array<{ tweet_id: string }>).map(r => r.tweet_id);
    let n = 0;
    for (const id of ids) n += Number(this.db.prepare('INSERT OR IGNORE INTO posted(tweet_id, run_id, posted_at) VALUES(?,?,?)').run(id, runId, now).changes);
    this.db.prepare('UPDATE runs SET posted_at=?, posted_message=? WHERE run_id=?').run(now, messageId ?? null, runId);
    // Older briefs that were never sent are stale now. Retire them so they stop
    // being flagged; their tweets stay undelivered (they weren't sent).
    this.db.prepare(`UPDATE runs SET posted_at=?, posted_message='superseded'
      WHERE kind='daily' AND posted_at IS NULL AND created_at < (SELECT created_at FROM runs WHERE run_id=?)`).run(now, runId);
    return n;
  }

  /** Local archive search over text, author and quoted text. */
  search(query: string, opts: { days?: number; limit?: number; topic?: string; author?: string } = {}): StoredTweet[] {
    const where: string[] = [];
    const params: unknown[] = [];
    for (const term of query.trim().split(/\s+/).filter(Boolean)) {
      where.push('(lower(t.text) LIKE ? OR lower(t.author) LIKE ? OR lower(t.body) LIKE ?)');
      const like = `%${term.toLowerCase()}%`;
      params.push(like, like, like);
    }
    if (opts.days) {
      where.push('t.created_at >= ?');
      params.push(new Date(Date.now() - opts.days * 86_400_000).toISOString());
    }
    if (opts.topic) {
      where.push('EXISTS (SELECT 1 FROM tweet_topics x WHERE x.tweet_id=t.tweet_id AND x.topic=?)');
      params.push(opts.topic);
    }
    if (opts.author) {
      where.push('lower(t.author)=lower(?)');
      params.push(opts.author.replace(/^@/, ''));
    }
    const limit = Math.max(1, Math.min(100, Math.floor(opts.limit ?? 20)));
    const rows = this.db.prepare(`SELECT t.*, p.posted_at FROM tweets t LEFT JOIN posted p ON p.tweet_id=t.tweet_id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY t.created_at DESC LIMIT ?`).all(...params, limit) as Array<Record<string, unknown>>;
    return rows.map(rowToTweet);
  }

  stats(): { tweets: number; runs: number; posted: number; lastRun?: { runId: string; label: string; postedAt?: number } } {
    const count = (sql: string) => Number((this.db.prepare(sql).get() as { n: number }).n);
    const last = this.db.prepare(`SELECT run_id, label, posted_at FROM runs WHERE kind='daily' ORDER BY created_at DESC LIMIT 1`).get() as Record<string, unknown> | undefined;
    return {
      tweets: count('SELECT count(*) AS n FROM tweets'),
      runs: count(`SELECT count(*) AS n FROM runs WHERE kind='daily'`),
      posted: count('SELECT count(*) AS n FROM posted'),
      lastRun: last ? { runId: String(last.run_id), label: String(last.label ?? ''), postedAt: last.posted_at === null ? undefined : Number(last.posted_at) } : undefined,
    };
  }
}

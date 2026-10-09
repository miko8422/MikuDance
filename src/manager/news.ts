// News archive for manager_bot: every tweet the X digest or an ad-hoc search
// has returned, which daily runs selected which tweets, and which tweets were
// actually delivered to the user. "Posted" is recorded only after the brief is
// sent, so a failed delivery is retried by the next run instead of lost.
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { openDatabaseSyncOrThrow, type DatabaseSyncLike } from '../services/sqlite-compat.js';
import type { FeedItem, FeedSource } from './feeds.js';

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
CREATE TABLE IF NOT EXISTS feed_items (
  source TEXT NOT NULL, item_id TEXT NOT NULL,
  title TEXT NOT NULL, url TEXT NOT NULL, summary TEXT, published_at TEXT, score REAL,
  body TEXT NOT NULL, first_seen_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL,
  PRIMARY KEY (source, item_id)
);
CREATE TABLE IF NOT EXISTS feed_run_items (
  run_id TEXT NOT NULL, source TEXT NOT NULL, item_id TEXT NOT NULL, rank INTEGER NOT NULL,
  PRIMARY KEY (run_id, source, item_id)
);
CREATE TABLE IF NOT EXISTS user_posted (
  user_id TEXT NOT NULL, tweet_id TEXT NOT NULL, run_id TEXT NOT NULL, posted_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, tweet_id)
);
CREATE TABLE IF NOT EXISTS user_feed_posted (
  user_id TEXT NOT NULL, source TEXT NOT NULL, item_id TEXT NOT NULL, run_id TEXT NOT NULL, posted_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, source, item_id)
);
CREATE TABLE IF NOT EXISTS feed_posted (
  source TEXT NOT NULL, item_id TEXT NOT NULL, run_id TEXT NOT NULL, posted_at INTEGER NOT NULL,
  PRIMARY KEY (source, item_id)
);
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

  // ─── other sources (AINews / HN / papers / GitHub / arXiv) ─────────────────

  upsertFeedItem(item: FeedItem, now = Date.now()): void {
    this.db.prepare(`INSERT INTO feed_items(source, item_id, title, url, summary, published_at, score, body, first_seen_at, last_seen_at)
      VALUES(?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(source, item_id) DO UPDATE SET title=excluded.title, summary=excluded.summary, score=excluded.score,
        body=excluded.body, last_seen_at=excluded.last_seen_at`)
      .run(item.source, item.itemId, item.title, item.url, item.summary ?? null, item.publishedAt ?? null, item.score ?? null,
        JSON.stringify(item), now, now);
  }

  /** Record one source's fetch as part of a feeds run (ranked as fetched). */
  ingestFeed(runId: string, source: FeedSource, items: FeedItem[], now = Date.now()): void {
    if (!this.db.prepare('SELECT 1 FROM runs WHERE run_id=?').get(runId)) {
      this.db.prepare(`INSERT INTO runs(run_id, kind, label, created_at) VALUES(?, 'feeds', ?, ?)`).run(runId, new Date(now).toISOString().slice(0, 10), now);
    }
    items.forEach((item, rank) => {
      this.upsertFeedItem(item, now);
      this.db.prepare('INSERT OR IGNORE INTO feed_run_items(run_id, source, item_id, rank) VALUES(?,?,?,?)').run(runId, source, item.itemId, rank);
    });
  }

  /** Items of this run/source not delivered yet (or delivered longer ago than `reshowAfterDays`). */
  unpostedFeed(runId: string, source: FeedSource, reshowAfterDays?: number, now = Date.now()): FeedItem[] {
    // Delivered items stay hidden, unless the source allows re-showing them
    // after a window (a repo still trending a week later).
    const cutoff = reshowAfterDays ? now - reshowAfterDays * 86_400_000 : undefined;
    const rows = this.db.prepare(`SELECT f.body, p.posted_at FROM feed_run_items r
        JOIN feed_items f ON f.source=r.source AND f.item_id=r.item_id
        LEFT JOIN feed_posted p ON p.source=r.source AND p.item_id=r.item_id
      WHERE r.run_id=? AND r.source=? ORDER BY r.rank`).all(runId, source) as Array<{ body: string; posted_at: number | null }>;
    return rows.filter(r => r.posted_at === null || (cutoff !== undefined && r.posted_at < cutoff)).map(r => JSON.parse(r.body) as FeedItem);
  }

  /** The feed messages for this run were sent: every item it listed is delivered. */
  markFeedPosted(runId: string, source?: FeedSource, now = Date.now()): number {
    const rows = (source
      ? this.db.prepare('SELECT source, item_id FROM feed_run_items WHERE run_id=? AND source=?').all(runId, source)
      : this.db.prepare('SELECT source, item_id FROM feed_run_items WHERE run_id=?').all(runId)) as Array<{ source: string; item_id: string }>;
    if (!rows.length && !this.db.prepare('SELECT 1 FROM runs WHERE run_id=?').get(runId)) throw new Error(`unknown run ${runId}`);
    for (const r of rows) {
      this.db.prepare(`INSERT INTO feed_posted(source, item_id, run_id, posted_at) VALUES(?,?,?,?)
        ON CONFLICT(source, item_id) DO UPDATE SET run_id=excluded.run_id, posted_at=excluded.posted_at`).run(r.source, r.item_id, runId, now);
    }
    if (!source) this.db.prepare('UPDATE runs SET posted_at=? WHERE run_id=?').run(now, runId);
    return rows.length;
  }

  /** Latest archived item of a source (e.g. the newest AINews issue). */
  latestFeedItem(source: FeedSource): FeedItem | undefined {
    const r = this.db.prepare('SELECT body FROM feed_items WHERE source=? ORDER BY published_at DESC LIMIT 1').get(source) as { body?: string } | undefined;
    return r?.body ? JSON.parse(r.body) as FeedItem : undefined;
  }

  // ─── per-user delivery (multi-user daily briefs) ────────────────────────────

  /** Selected tweets of a run this user hasn't been sent yet. */
  unpostedForUser(runId: string, userId: string): Array<StoredTweet & { section: string }> {
    const rows = this.db.prepare(`SELECT t.*, i.section, NULL AS posted_at FROM run_items i
        JOIN tweets t ON t.tweet_id=i.tweet_id
      WHERE i.run_id=? AND i.selected=1
        AND NOT EXISTS (SELECT 1 FROM user_posted p WHERE p.user_id=? AND p.tweet_id=i.tweet_id)
      ORDER BY i.section, t.created_at DESC`).all(runId, userId) as Array<Record<string, unknown>>;
    return rows.map(r => ({ ...rowToTweet(r), section: String(r.section) }));
  }

  markPostedForUser(runId: string, userId: string, tweetIds: string[], now = Date.now()): number {
    let n = 0;
    for (const id of tweetIds) n += Number(this.db.prepare('INSERT OR IGNORE INTO user_posted(user_id, tweet_id, run_id, posted_at) VALUES(?,?,?,?)').run(userId, id, runId, now).changes);
    return n;
  }

  /** Items of this feeds run/source this user hasn't been sent (or only longer ago than `reshowAfterDays`). */
  unpostedFeedForUser(runId: string, source: FeedSource, userId: string, reshowAfterDays?: number, now = Date.now()): FeedItem[] {
    const cutoff = reshowAfterDays ? now - reshowAfterDays * 86_400_000 : undefined;
    const rows = this.db.prepare(`SELECT f.body, p.posted_at FROM feed_run_items r
        JOIN feed_items f ON f.source=r.source AND f.item_id=r.item_id
        LEFT JOIN user_feed_posted p ON p.user_id=? AND p.source=r.source AND p.item_id=r.item_id
      WHERE r.run_id=? AND r.source=? ORDER BY r.rank`).all(userId, runId, source) as Array<{ body: string; posted_at: number | null }>;
    return rows.filter(r => r.posted_at === null || (cutoff !== undefined && r.posted_at < cutoff)).map(r => JSON.parse(r.body) as FeedItem);
  }

  markFeedPostedForUser(runId: string, userId: string, items: Array<Pick<FeedItem, 'source' | 'itemId'>>, now = Date.now()): number {
    for (const i of items) {
      this.db.prepare(`INSERT INTO user_feed_posted(user_id, source, item_id, run_id, posted_at) VALUES(?,?,?,?,?)
        ON CONFLICT(user_id, source, item_id) DO UPDATE SET run_id=excluded.run_id, posted_at=excluded.posted_at`).run(userId, i.source, i.itemId, runId, now);
    }
    return items.length;
  }

  /** Latest run of a kind created after `sinceMs` (shared daily collection). */
  latestRun(kind: 'daily' | 'feeds', sinceMs: number): { runId: string; createdAt: number } | undefined {
    const r = this.db.prepare('SELECT run_id, created_at FROM runs WHERE kind=? AND created_at>=? ORDER BY created_at DESC LIMIT 1').get(kind, sinceMs) as Record<string, unknown> | undefined;
    return r ? { runId: String(r.run_id), createdAt: Number(r.created_at) } : undefined;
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

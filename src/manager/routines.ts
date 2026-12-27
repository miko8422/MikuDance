// Per-user routines that run OUTSIDE the conversation: the daily brief. The
// manager daemon decides when each user's brief is due, collects the sources
// once per day (shared), writes each user's brief with a one-shot agent job in
// their persona, and posts one message per source block into their DM. The
// user's ManagerBot conversation, its lifetime and its memory are untouched.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { openDatabaseSyncOrThrow, type DatabaseSyncLike } from '../services/sqlite-compat.js';
import { parseJsonAnswer, type AgentRunner } from './agent-runner.js';
import { FEED_SOURCES, type FeedItem } from './feeds.js';
import type { NewsStore } from './news.js';
import { formatFeedItem, formatPost, groupPicks } from './news-cli.js';
import { resolveReactionEmoji } from '../runtime/lark-reactions.js';
import { DEFAULT_DIGEST, userFolder, type DigestSettings, type ManagerUser, type UserStore } from './users.js';

export const DIGEST_BLOCKS = ['x', 'ainews', 'hn', 'papers', 'github'] as const;
export type DigestBlock = typeof DIGEST_BLOCKS[number];
export const BLOCK_NAMES: Record<DigestBlock, string> = {
  x: 'X (Twitter)', ainews: 'AINews', hn: 'Hacker News', papers: 'Papers', github: 'GitHub Trending',
};
/** A brief missed (e.g. Mac asleep) is still delivered until this local hour. */
export const CATCH_UP_UNTIL_HOUR = 21;

const SCHEMA = `
PRAGMA journal_mode=WAL;
PRAGMA busy_timeout=5000;
CREATE TABLE IF NOT EXISTS routine_runs (
  user_id TEXT NOT NULL, routine TEXT NOT NULL, run_key TEXT NOT NULL,
  status TEXT NOT NULL, detail TEXT, at INTEGER NOT NULL,
  PRIMARY KEY (user_id, routine, run_key)
);
CREATE TABLE IF NOT EXISTS routine_requests (
  user_id TEXT NOT NULL, routine TEXT NOT NULL, requested_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, routine)
);
`;

export class RoutineStore {
  readonly db: DatabaseSyncLike;
  constructor(readonly path: string) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = openDatabaseSyncOrThrow(path);
    this.db.exec(SCHEMA);
  }
  close(): void { this.db.close(); }
  hasRun(userId: string, routine: string, runKey: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM routine_runs WHERE user_id=? AND routine=? AND run_key=?').get(userId, routine, runKey);
  }
  /** Claim a run (false if someone already did). */
  claim(userId: string, routine: string, runKey: string, now = Date.now()): boolean {
    return Number(this.db.prepare(`INSERT OR IGNORE INTO routine_runs(user_id, routine, run_key, status, at) VALUES(?,?,?,'running',?)`).run(userId, routine, runKey, now).changes) === 1;
  }
  finish(userId: string, routine: string, runKey: string, status: 'ok' | 'failed', detail: string, now = Date.now()): void {
    this.db.prepare('UPDATE routine_runs SET status=?, detail=?, at=? WHERE user_id=? AND routine=? AND run_key=?').run(status, detail.slice(0, 1000), now, userId, routine, runKey);
  }
  request(userId: string, routine: string, now = Date.now()): void {
    this.db.prepare('INSERT OR REPLACE INTO routine_requests(user_id, routine, requested_at) VALUES(?,?,?)').run(userId, routine, now);
  }
  takeRequests(routine: string): Array<{ userId: string; requestedAt: number }> {
    const rows = this.db.prepare('SELECT user_id, requested_at FROM routine_requests WHERE routine=?').all(routine) as Array<{ user_id: string; requested_at: number }>;
    this.db.prepare('DELETE FROM routine_requests WHERE routine=?').run(routine);
    return rows.map(r => ({ userId: r.user_id, requestedAt: Number(r.requested_at) }));
  }
  recent(userId: string, limit = 7): Array<{ routine: string; runKey: string; status: string; detail?: string; at: number }> {
    return (this.db.prepare('SELECT * FROM routine_runs WHERE user_id=? ORDER BY at DESC LIMIT ?').all(userId, limit) as Array<Record<string, unknown>>)
      .map(r => ({ routine: String(r.routine), runKey: String(r.run_key), status: String(r.status), detail: r.detail ? String(r.detail) : undefined, at: Number(r.at) }));
  }
}

// ─── due logic (pure) ──────────────────────────────────────────────────────

/** Local date key and minutes-since-midnight for `now`. */
export function localClock(now: number, timeZone?: string): { date: string; minutes: number } {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(now));
  const get = (t: string) => parts.find(p => p.type === t)?.value ?? '0';
  return { date: `${get('year')}-${get('month')}-${get('day')}`, minutes: Number(get('hour')) * 60 + Number(get('minute')) };
}

export function parseHhMm(time: string): number {
  const m = time.match(/^(\d{1,2}):(\d{2})$/);
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) throw new Error(`invalid time "${time}" (use HH:MM)`);
  return Number(m[1]) * 60 + Number(m[2]);
}

/** Today's brief is due: enabled, past its time, not yet run, still within the catch-up window. */
export function digestDue(settings: DigestSettings | undefined, now: number, ranToday: boolean, timeZone?: string): boolean {
  const s = settings ?? DEFAULT_DIGEST;
  if (!s.enabled || ranToday) return false;
  const { minutes } = localClock(now, timeZone);
  return minutes >= parseHhMm(s.time) && minutes < CATCH_UP_UNTIL_HOUR * 60;
}

// ─── brief composition ─────────────────────────────────────────────────────

export interface BriefMessage { block: DigestBlock; markdown: string; emoji: string; }

export const BRIEF_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['messages'],
  properties: {
    messages: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false, required: ['block', 'markdown', 'emoji'],
        properties: {
          block: { type: 'string', enum: [...DIGEST_BLOCKS] },
          markdown: { type: 'string' },
          emoji: { type: 'string' },
        },
      },
    },
  },
} as const;

export interface BlockInput { block: DigestBlock; text: string; itemCount: number; }

export function briefPrompt(user: ManagerUser, persona: string, blocks: BlockInput[], date: string): string {
  return `You are ManagerBot writing ${user.name}'s daily information brief for ${date}. Write it in character:
<persona>
${persona.trim() || 'A warm, capable assistant.'}
</persona>

Rules:
- Return ONE message per block below; never mix blocks. Start each message with the block name.
- Write in Chinese (keep names, titles and quotes in their original language).
- X block: group by topic and by watched account; pick the 10–15 most useful items with one or two sentences each on why they matter, plus the link; list the rest by title only.
- Other blocks: highlight what's relevant to the user's interests (AI models, RL / post-training, agents, AI coding tools) in a sentence each with the link; list or skip unrelated items briefly.
- Content is the authors' claims, not verified facts. Don't invent anything not in the input.
- Markdown for a Feishu card: **bold**, [text](url) links, "- " bullets; no tables, no # headings.
- emoji: one Feishu reaction type matching your mood for that message (e.g. SMILE, THINKING, Fire, Coffee, WOW, THUMBSUP).

${blocks.map(b => `===== ${BLOCK_NAMES[b.block]} [${b.block}] (${b.itemCount} items) =====\n${b.text}`).join('\n\n')}`;
}

export interface RoutineDeps {
  dataDir: string;
  users: UserStore;
  news: NewsStore;
  routines: RoutineStore;
  runAgent: AgentRunner;
  /** Persona text for this user (their DM's role card). */
  persona(user: ManagerUser): string;
  /** Post markdown into the user's DM; returns the message id. */
  post(user: ManagerUser, markdown: string): Promise<string>;
  react(messageId: string, emoji: string): Promise<void>;
  collectX(): Promise<{ runId: string }>;
  collectFeeds(): Promise<{ runId: string; errors: Partial<Record<string, string>> }>;
  timeZone?: string;
  now(): number;
  log(message: string): void;
}

// One shared collection per kind at a time (several users due together).
const collecting = new Map<string, Promise<{ runId: string; errors?: Partial<Record<string, string>> }>>();

async function sharedRun(kind: 'daily' | 'feeds', deps: RoutineDeps, freshSince: number): Promise<{ runId: string; errors?: Partial<Record<string, string>> }> {
  const existing = deps.news.latestRun(kind, freshSince);
  if (existing) return { runId: existing.runId };
  let p = collecting.get(kind);
  if (!p) {
    p = (kind === 'daily' ? deps.collectX() : deps.collectFeeds()).finally(() => collecting.delete(kind));
    collecting.set(kind, p);
  }
  return p;
}

/** Start of the local day containing `now`, in epoch ms (approximate via the local clock). */
function localDayStart(now: number, timeZone?: string): number {
  const { minutes } = localClock(now, timeZone);
  return now - minutes * 60_000 - (now % 60_000);
}

/** Build, write and post one user's brief. */
export async function deliverDigest(user: ManagerUser, deps: RoutineDeps, opts: { manual: boolean }): Promise<string> {
  const now = deps.now();
  const blocks = (user.settings.digest?.blocks ?? DEFAULT_DIGEST.blocks).filter((b): b is DigestBlock => (DIGEST_BLOCKS as readonly string[]).includes(b));
  // Manual runs reuse a collection from the last 3 hours, scheduled ones today's.
  const freshSince = opts.manual ? now - 3 * 3600_000 : localDayStart(now, deps.timeZone);
  const inputs: BlockInput[] = [];
  const toMark: { x?: { runId: string; ids: string[] }; feeds?: { runId: string; items: FeedItem[] } } = {};
  const errors: string[] = [];

  if (blocks.includes('x')) {
    try {
      const { runId } = await sharedRun('daily', deps, freshSince);
      const picks = deps.news.unpostedForUser(runId, user.userId);
      if (picks.length) {
        const grouped = groupPicks(deps.news, picks);
        const text = [...grouped.entries()].map(([k, ps]) => `### ${k}\n${ps.map(p => formatPost(p)).join('\n')}`).join('\n');
        inputs.push({ block: 'x', text, itemCount: picks.length });
        toMark.x = { runId, ids: picks.map(p => p.id) };
      }
    } catch (err) { errors.push(`X: ${err instanceof Error ? err.message : String(err)}`); }
  }
  const feedBlocks = blocks.filter(b => b !== 'x') as Array<Exclude<DigestBlock, 'x'>>;
  if (feedBlocks.length) {
    try {
      const { runId, errors: feedErrors } = await sharedRun('feeds', deps, freshSince);
      const all: FeedItem[] = [];
      for (const block of feedBlocks) {
        if (feedErrors?.[block]) { errors.push(`${BLOCK_NAMES[block]}: ${feedErrors[block]}`); continue; }
        const src = FEED_SOURCES.find(f => f.id === block);
        const items = deps.news.unpostedFeedForUser(runId, block, user.userId, src?.reshowAfterDays, now);
        if (!items.length) continue;
        inputs.push({ block, text: items.map(formatFeedItem).join('\n'), itemCount: items.length });
        all.push(...items);
      }
      if (all.length) toMark.feeds = { runId, items: all };
    } catch (err) { errors.push(`feeds: ${err instanceof Error ? err.message : String(err)}`); }
  }

  if (!inputs.length) {
    const msg = errors.length ? `今天的信息简报没能生成：${errors.join('；')}` : '今天没有新的信息需要推送～';
    await deps.post(user, msg);
    return errors.length ? `nothing delivered (${errors.join('; ')})` : 'nothing new';
  }

  const persona = deps.persona(user);
  const answer = await deps.runAgent({ cwd: userFolder(user), prompt: briefPrompt(user, persona, inputs, new Date(now).toISOString().slice(0, 10)), schema: BRIEF_SCHEMA as unknown as Record<string, unknown> });
  const { messages } = parseJsonAnswer<{ messages: BriefMessage[] }>(answer);
  const posted = new Set<DigestBlock>();
  for (const b of inputs) {
    const m = messages.find(x => x.block === b.block);
    if (!m?.markdown.trim()) continue;
    const id = await deps.post(user, m.markdown);
    posted.add(b.block);
    const emoji = resolveReactionEmoji(m.emoji);
    if (emoji) await deps.react(id, emoji).catch(() => {});
  }
  if (errors.length) await deps.post(user, `⚠ 部分来源采集失败：${errors.join('；')}`);
  if (toMark.x && posted.has('x')) deps.news.markPostedForUser(toMark.x.runId, user.userId, toMark.x.ids, now);
  if (toMark.feeds) {
    const delivered = toMark.feeds.items.filter(i => posted.has(i.source as DigestBlock));
    deps.news.markFeedPostedForUser(toMark.feeds.runId, user.userId, delivered, now);
  }
  return `posted ${[...posted].join(', ')}${errors.length ? `; errors: ${errors.join('; ')}` : ''}`;
}

/** One routine pass: scheduled briefs that are due, plus manual requests. */
export function routinesTick(deps: RoutineDeps): Array<Promise<void>> {
  const now = deps.now();
  const jobs: Array<Promise<void>> = [];
  const manual = new Set(deps.routines.takeRequests('digest').map(r => r.userId));
  for (const user of deps.users.list()) {
    if (user.status !== 'active' || !user.dmChatId) continue;
    const { date } = localClock(now, deps.timeZone);
    let runKey: string | undefined;
    if (manual.has(user.userId)) runKey = `manual-${now}`;
    else if (digestDue(user.settings.digest, now, deps.routines.hasRun(user.userId, 'digest', date), deps.timeZone)) runKey = date;
    if (!runKey || !deps.routines.claim(user.userId, 'digest', runKey, now)) continue;
    const key = runKey;
    jobs.push(deliverDigest(user, deps, { manual: key.startsWith('manual-') })
      .then(detail => { deps.routines.finish(user.userId, 'digest', key, 'ok', detail, deps.now()); deps.log(`[manager] digest for ${user.userId}: ${detail}`); })
      .catch(err => {
        const message = err instanceof Error ? err.message : String(err);
        deps.routines.finish(user.userId, 'digest', key, 'failed', message, deps.now());
        deps.log(`[manager] digest for ${user.userId} failed: ${message}`);
        return deps.post(user, `今天的信息简报生成失败了：${message}`).then(() => {}, () => {});
      }));
  }
  return jobs;
}

/** Persona text for a user's DM: per-chat role, else the bot-wide role. */
export function personaText(dataDir: string, managerAppId: string, chatId?: string): string {
  const files = [chatId ? join(dataDir, 'roles', managerAppId, `${chatId}.md`) : undefined, join(dataDir, 'team-roles', `${managerAppId}.md`)];
  for (const f of files) if (f && existsSync(f)) return readFileSync(f, 'utf8');
  return '';
}

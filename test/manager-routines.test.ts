import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { digestDue, localClock, routinesTick, RoutineStore, type RoutineDeps } from '../src/manager/routines.js';
import { NewsStore, type NewsPost } from '../src/manager/news.js';
import { UserStore } from '../src/manager/users.js';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const TZ = 'Asia/Tokyo';
const at = (iso: string) => Date.parse(iso); // UTC instants

describe('daily brief due time', () => {
  const s = { enabled: true, time: '09:00', blocks: ['x'] };
  it('fires after the local time, once, and catches up until 21:00', () => {
    expect(localClock(at('2026-10-10T00:00:00Z'), TZ)).toEqual({ date: '2026-10-10', minutes: 540 });
    expect(digestDue(s, at('2026-10-09T23:59:00Z'), false, TZ)).toBe(false); // 08:59 JST
    expect(digestDue(s, at('2026-10-10T00:00:00Z'), false, TZ)).toBe(true);  // 09:00
    expect(digestDue(s, at('2026-10-10T05:00:00Z'), false, TZ)).toBe(true);  // 14:00, Mac woke late
    expect(digestDue(s, at('2026-10-10T12:00:00Z'), false, TZ)).toBe(false); // 21:00, too late
    expect(digestDue(s, at('2026-10-10T01:00:00Z'), true, TZ)).toBe(false);  // already ran
    expect(digestDue({ ...s, enabled: false }, at('2026-10-10T01:00:00Z'), false, TZ)).toBe(false);
  });
});

describe('per-user daily brief', () => {
  function setup() {
    const root = mkdtempSync(join(tmpdir(), 'mgr-routine-')); dirs.push(root);
    const db = join(root, 'db.sqlite');
    const users = new UserStore(db); const routines = new RoutineStore(db); const news = new NewsStore(join(root, 'news.sqlite'));
    news.setSetting('project', join(root, 'no-project'));
    for (const id of ['alice', 'bob']) {
      users.add({ userId: id, contact: `on_${id}` });
      users.bindIdentity(id, { dmChatId: `oc_${id}` });
      users.update(id, { settings: { digest: { enabled: true, time: '09:00', blocks: ['x', 'hn'] } } });
    }
    const post = (id: string): NewsPost => ({ id, author: 'karpathy', created_at: new Date().toISOString(), text: `post ${id}`, url: `https://x.com/k/status/${id}`, matched_topics: ['llm_research'] });
    const posted: string[] = [];
    let collects = 0;
    const deps: RoutineDeps = {
      dataDir: root, users, news, routines, timeZone: TZ,
      runAgent: async (job) => {
        const blocks = [...job.prompt.matchAll(/\[(x|hn|ainews|papers|github)\] \(/g)].map(m => m[1]);
        return JSON.stringify({ messages: blocks.map(b => ({ block: b, markdown: `${b} brief`, emoji: 'Coffee' })) });
      },
      persona: () => 'Natsume',
      post: async (user, md) => { posted.push(`${user.userId}:${md}`); return `om_${posted.length}`; },
      react: async () => {},
      collectX: async () => {
        collects++;
        const runId = `daily-${collects}`;
        news.ingestDigest(runId, 'd', { collected_at: '', search: [post('1'), post('2')], accounts: [], selected_ids: ['1', '2'] }, deps.now());
        return { runId };
      },
      collectFeeds: async () => {
        const runId = `feeds-${collects}`;
        news.ingestFeed(runId, 'hn', [{ source: 'hn', itemId: '42', title: 'Show HN', url: 'u' }], deps.now());
        return { runId, errors: {} };
      },
      now: () => at('2026-10-10T00:05:00Z'),
      log: () => {},
    };
    return { users, news, routines, deps, posted, collectCount: () => collects };
  }

  it('collects once, posts one message per block per user, and tracks delivery per user', async () => {
    const t = setup();
    await Promise.all(routinesTick(t.deps));
    expect(t.collectCount()).toBe(1);
    expect(t.posted.sort()).toEqual(['alice:hn brief', 'alice:x brief', 'bob:hn brief', 'bob:x brief']);
    expect(t.news.unpostedForUser('daily-1', 'alice')).toEqual([]);
    expect(t.news.unpostedForUser('daily-1', 'carol').map(p => p.id).sort()).toEqual(['1', '2']);
    // Same day: nothing more.
    expect(routinesTick(t.deps)).toHaveLength(0);
  });

  it('runs a manual request now, reusing the recent collection, and says when nothing is new', async () => {
    const t = setup();
    await Promise.all(routinesTick(t.deps));
    t.posted.length = 0;
    t.routines.request('alice', 'digest');
    await Promise.all(routinesTick(t.deps));
    expect(t.collectCount()).toBe(1);
    expect(t.posted).toEqual(['alice:今天没有新的信息需要推送～']);
  });
});

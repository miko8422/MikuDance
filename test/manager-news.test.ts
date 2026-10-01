import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NewsStore, type DigestFile, type NewsPost } from '../src/manager/news.js';
import { formatPost } from '../src/manager/news-cli.js';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const post = (id: string, over: Partial<NewsPost> = {}): NewsPost => ({
  id, author: 'karpathy', created_at: new Date().toISOString(), text: `post ${id} about GRPO training`,
  url: `https://x.com/karpathy/status/${id}`, metrics: { like_count: 10 }, matched_topics: ['post_training'], sources: ['q'], ...over,
});
const digest = (search: NewsPost[], accounts: NewsPost[], selected: string[]): DigestFile =>
  ({ collected_at: new Date().toISOString(), search, accounts, selected_ids: selected, notices: [] });

function store() {
  const dir = mkdtempSync(join(tmpdir(), 'mgr-news-')); dirs.push(dir);
  return new NewsStore(join(dir, 'news.sqlite'));
}

describe('manager news archive', () => {
  it('never re-delivers a tweet once a brief containing it was marked sent', () => {
    const s = store();
    s.ingestDigest('r1', '2026-09-30', digest([post('1'), post('2')], [post('3', { author: 'steipete' })], ['1', '3']));
    expect(s.unposted('r1').map(t => t.id).sort()).toEqual(['1', '3']);
    expect(s.markPosted('r1', 'om_x')).toBe(2);
    // Next day the digest selects 1 again plus a new one.
    s.ingestDigest('r2', '2026-10-01', digest([post('1'), post('4')], [], ['1', '4']));
    expect(s.unposted('r2').map(t => t.id)).toEqual(['4']);
    expect(s.pendingRuns('r2')).toEqual([]);
    s.close();
  });

  it('keeps an unsent run pending so its picks come back', () => {
    const s = store();
    s.ingestDigest('r1', 'd1', digest([post('1')], [], ['1']));
    s.ingestDigest('r2', 'd2', digest([post('1')], [], ['1']), Date.now() + 1);
    expect(s.pendingRuns('r2').map(r => r.runId)).toEqual(['r1']);
    expect(s.unposted('r2').map(t => t.id)).toEqual(['1']);
    expect(() => s.markPosted('nope')).toThrow(/unknown run/);
    s.ingestDigest('r3', 'd3', digest([post('2')], [], ['2']), Date.now() + 2);
    s.markPosted('r3');
    expect(s.pendingRuns()).toEqual([]);
    expect(s.search('', {}).find(t => t.id === '1')?.postedAt).toBeUndefined();
    s.close();
  });

  it('searches the archive by words, author and topic, including live-search results', () => {
    const s = store();
    s.ingestDigest('r1', 'd1', digest([post('1'), post('2', { text: 'Claude Code tips', matched_topics: ['coding_tools'] })], [], []));
    s.ingestSearch([post('9', { author: 'someone', text: '强化学习 GRPO 新论文' })]);
    expect(s.search('grpo').map(t => t.id).sort()).toEqual(['1', '9']);
    expect(s.search('claude code').map(t => t.id)).toEqual(['2']);
    expect(s.search('', { topic: 'coding_tools' }).map(t => t.id)).toEqual(['2']);
    expect(s.search('', { author: '@someone' }).map(t => t.id)).toEqual(['9']);
    expect(s.stats()).toMatchObject({ tweets: 3, runs: 1, posted: 0 });
    s.close();
  });

  it('formats a post with its link and research links', () => {
    const text = formatPost(post('5', { text: 'paper https://t.co/abc', links: ['https://arxiv.org/abs/1', 'https://x.com/y'] }));
    expect(text).toContain('@karpathy');
    expect(text).toContain('https://x.com/karpathy/status/5');
    expect(text).toContain('https://arxiv.org/abs/1');
    expect(text).not.toContain('t.co');
  });
});

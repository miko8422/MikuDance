import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { arxivQuery, parseAinewsRss, parseArxivAtom, parseGithubTrending, parseHfDailyPapers, parseHnFrontPage, type FeedItem } from '../src/manager/feeds.js';
import { NewsStore } from '../src/manager/news.js';
import { formatFeedItem } from '../src/manager/news-cli.js';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe('feed parsers', () => {
  it('parses AINews RSS newest first with decoded summary', () => {
    const xml = `<rss><channel>
      <item><title>old &amp; quiet</title><link>https://news.smol.ai/issues/a/</link><pubDate>Mon, 01 Sep 2026 05:00:00 GMT</pubDate><description>**Anthropic** shipped &apos;x&apos;</description></item>
      <item><title><![CDATA[GPT news]]></title><link>https://news.smol.ai/issues/b/</link><pubDate>Tue, 02 Sep 2026 05:00:00 GMT</pubDate><description>&lt;p&gt;hello&lt;/p&gt;</description></item>
    </channel></rss>`;
    const items = parseAinewsRss(xml);
    expect(items.map(i => i.title)).toEqual(['GPT news', 'old & quiet']);
    expect(items[0]!.summary).toBe('hello');
    expect(items[1]!.summary).toBe("**Anthropic** shipped 'x'");
  });

  it('parses HN hits ranked by points with a discussion link', () => {
    const items = parseHnFrontPage(JSON.stringify({ hits: [
      { objectID: '1', title: 'Ask HN', points: 10, num_comments: 3 },
      { objectID: '2', title: 'Gemini', url: 'https://g.dev', points: 900, num_comments: 400, created_at: '2026-09-30T20:00:00Z' },
    ] }));
    expect(items.map(i => i.itemId)).toEqual(['2', '1']);
    expect(items[1]!.url).toBe('https://news.ycombinator.com/item?id=1');
  });

  it('parses HF daily papers ranked by upvotes with arXiv links', () => {
    const items = parseHfDailyPapers(JSON.stringify([
      { paper: { id: '2609.1', title: 'Low', upvotes: 3, summary: 'abs' } },
      { paper: { id: '2609.2', title: 'High\n paper', upvotes: 99, ai_summary: 'short' } },
    ]));
    expect(items[0]).toMatchObject({ itemId: '2609.2', title: 'High paper', url: 'https://arxiv.org/abs/2609.2', summary: 'short', score: 99 });
  });

  it('parses GitHub trending rows', () => {
    const html = `<article class="Box-row"><h2><a href="/NVIDIA/OpenShell">x</a></h2>
      <p class="col-9 color-fg-muted my-1"> Safe runtime &amp; more </p>
      <span itemprop="programmingLanguage">Rust</span>
      <a href="/NVIDIA/OpenShell/stargazers" class="Link"><svg></svg> 13,060</a>
      <span class="d-inline-block float-sm-right"><svg></svg> 1,281 stars today</span></article>`;
    const [repo] = parseGithubTrending(html);
    expect(repo).toMatchObject({ itemId: 'NVIDIA/OpenShell', summary: 'Safe runtime & more', score: 1281 });
    expect(repo!.extra).toMatchObject({ language: 'Rust', stars: 13060 });
  });

  it('parses arXiv Atom and builds an AND query', () => {
    const xml = `<feed><entry><id>http://arxiv.org/abs/2609.29050v2</id><published>2026-09-24T00:00:00Z</published>
      <title>SLCA-GRPO:
        Credit</title><summary> Tool agents. </summary>
      <author><name>Yan Zhan</name></author><author><name>Bo Liu</name></author>
      <category term="cs.LG"/></entry></feed>`;
    const [p] = parseArxivAtom(xml);
    expect(p).toMatchObject({ itemId: '2609.29050', title: 'SLCA-GRPO: Credit', url: 'https://arxiv.org/abs/2609.29050', summary: 'Tool agents.' });
    expect(arxivQuery('GRPO agent!', 'cs.CL')).toBe('all:GRPO AND all:agent AND cat:cs.CL');
    expect(formatFeedItem(p!)).toContain('Yan Zhan, Bo Liu');
  });
});

describe('feed delivery tracking', () => {
  it('keeps sources separate, delivers once, and re-shows trending repos after the window', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mgr-feeds-')); dirs.push(dir);
    const s = new NewsStore(join(dir, 'news.sqlite'));
    const hn: FeedItem = { source: 'hn', itemId: '1', title: 'Story', url: 'u' };
    const repo: FeedItem = { source: 'github', itemId: 'a/b', title: 'a/b', url: 'g' };
    s.ingestFeed('f1', 'hn', [hn]);
    s.ingestFeed('f1', 'github', [repo]);
    expect(s.unpostedFeed('f1', 'hn').map(i => i.itemId)).toEqual(['1']);
    expect(s.unpostedFeed('f1', 'github').map(i => i.itemId)).toEqual(['a/b']);
    expect(s.markFeedPosted('f1')).toBe(2);
    s.ingestFeed('f2', 'hn', [hn]);
    s.ingestFeed('f2', 'github', [repo]);
    expect(s.unpostedFeed('f2', 'hn')).toEqual([]);
    expect(s.unpostedFeed('f2', 'github', 7)).toEqual([]);
    expect(s.unpostedFeed('f2', 'github', 7, Date.now() + 8 * 86_400_000).map(i => i.itemId)).toEqual(['a/b']);
    s.close();
  });
});

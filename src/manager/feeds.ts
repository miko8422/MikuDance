// Non-X information sources for manager_bot. Each source is its own block:
// items are fetched, archived and delivered per source and never merged.
// Parsers are pure (string in, items out) so they're testable offline.

export type FeedSource = 'ainews' | 'hn' | 'papers' | 'github' | 'arxiv';

export interface FeedItem {
  source: FeedSource;
  itemId: string;
  title: string;
  url: string;
  summary?: string;
  publishedAt?: string;
  /** Source-native popularity: HN points, paper upvotes, stars today. */
  score?: number;
  extra?: Record<string, unknown>;
}

export const FEED_SOURCES: ReadonlyArray<{ id: Exclude<FeedSource, 'arxiv'>; name: string; reshowAfterDays?: number }> = [
  { id: 'ainews', name: 'AINews (smol.ai)' },
  { id: 'hn', name: 'Hacker News' },
  { id: 'papers', name: 'Papers (arXiv · HF Daily Papers)' },
  // A repo still trending a week later is news again.
  { id: 'github', name: 'GitHub Trending', reshowAfterDays: 7 },
];

const UA = 'Mozilla/5.0 (Macintosh) miku-runtime-manager/1.0';

async function get(url: string, accept = '*/*'): Promise<string> {
  const res = await fetch(url, { headers: { 'user-agent': UA, accept }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`${new URL(url).host} answered HTTP ${res.status}`);
  return res.text();
}

export function decodeEntities(s: string): string {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;|&#x27;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&');
}

function stripTags(s: string): string {
  return decodeEntities(s).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

function clip(s: string | undefined, max: number): string | undefined {
  if (!s) return undefined;
  const t = s.trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function tag(block: string, name: string): string | undefined {
  return block.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`))?.[1];
}

// ─── AINews (smol.ai RSS) ───────────────────────────────────────────────────

export function parseAinewsRss(xml: string): FeedItem[] {
  const items: FeedItem[] = [];
  for (const block of xml.match(/<item>[\s\S]*?<\/item>/g) ?? []) {
    const link = decodeEntities(tag(block, 'link') ?? '').trim();
    const pub = tag(block, 'pubDate');
    if (!link) continue;
    items.push({
      source: 'ainews',
      itemId: link,
      title: stripTags(tag(block, 'title') ?? link),
      url: link,
      summary: clip(stripTags(tag(block, 'description') ?? ''), 1500),
      publishedAt: pub ? new Date(pub).toISOString() : undefined,
    });
  }
  return items.sort((a, b) => (b.publishedAt ?? '').localeCompare(a.publishedAt ?? ''));
}

// ─── Hacker News (Algolia) ─────────────────────────────────────────────────

export function parseHnFrontPage(json: string): FeedItem[] {
  const hits = (JSON.parse(json) as { hits?: Array<Record<string, unknown>> }).hits ?? [];
  return hits.map(h => {
    const id = String(h.objectID);
    const discussion = `https://news.ycombinator.com/item?id=${id}`;
    return {
      source: 'hn' as const,
      itemId: id,
      title: String(h.title ?? ''),
      url: typeof h.url === 'string' && h.url ? h.url : discussion,
      publishedAt: typeof h.created_at === 'string' ? h.created_at : undefined,
      score: Number(h.points ?? 0),
      extra: { comments: Number(h.num_comments ?? 0), discussion },
    };
  }).sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
}

// ─── Papers (HF Daily Papers = arXiv papers ranked by upvotes) ─────────────

export function parseHfDailyPapers(json: string): FeedItem[] {
  const rows = JSON.parse(json) as Array<{ paper?: Record<string, unknown>; publishedAt?: string }>;
  return rows.filter(r => r.paper?.id).map(r => {
    const p = r.paper!;
    const id = String(p.id);
    return {
      source: 'papers' as const,
      itemId: id,
      title: String(p.title ?? id).replace(/\s+/g, ' ').trim(),
      url: `https://arxiv.org/abs/${id}`,
      summary: clip(String(p.ai_summary ?? p.summary ?? '').replace(/\s+/g, ' '), 600),
      publishedAt: typeof p.publishedAt === 'string' ? p.publishedAt : r.publishedAt,
      score: Number(p.upvotes ?? 0),
      extra: { hf: `https://huggingface.co/papers/${id}` },
    };
  }).sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
}

// ─── GitHub Trending (HTML; there is no API) ───────────────────────────────

export function parseGithubTrending(html: string): FeedItem[] {
  const items: FeedItem[] = [];
  for (const block of html.match(/<article class="Box-row">[\s\S]*?<\/article>/g) ?? []) {
    const repo = block.match(/href="\/([^/"]+\/[^/"]+)\/stargazers"/)?.[1];
    if (!repo) continue;
    const description = block.match(/<p class="col-9[^"]*">([\s\S]*?)<\/p>/)?.[1];
    const language = block.match(/itemprop="programmingLanguage">([^<]*)</)?.[1];
    const stars = block.match(/\/stargazers"[^>]*>[\s\S]*?([\d,]+)\s*<\/a>/)?.[1];
    const today = block.match(/([\d,]+)\s+stars? today/)?.[1];
    items.push({
      source: 'github',
      itemId: repo,
      title: repo,
      url: `https://github.com/${repo}`,
      summary: description ? stripTags(description) : undefined,
      score: today ? Number(today.replace(/,/g, '')) : undefined,
      extra: { language: language?.trim() || undefined, stars: stars ? Number(stars.replace(/,/g, '')) : undefined },
    });
  }
  return items;
}

// ─── arXiv search (export API, Atom) ───────────────────────────────────────

export function parseArxivAtom(xml: string): FeedItem[] {
  const items: FeedItem[] = [];
  for (const entry of xml.match(/<entry>[\s\S]*?<\/entry>/g) ?? []) {
    const idUrl = (tag(entry, 'id') ?? '').trim();
    const id = idUrl.replace(/^https?:\/\/arxiv\.org\/abs\//, '').replace(/v\d+$/, '');
    if (!id) continue;
    const authors = [...entry.matchAll(/<author>\s*<name>([\s\S]*?)<\/name>/g)].map(m => stripTags(m[1]!));
    const categories = [...entry.matchAll(/<category[^>]*term="([^"]+)"/g)].map(m => m[1]!);
    items.push({
      source: 'arxiv',
      itemId: id,
      title: stripTags(tag(entry, 'title') ?? id),
      url: `https://arxiv.org/abs/${id}`,
      summary: clip(stripTags(tag(entry, 'summary') ?? ''), 700),
      publishedAt: (tag(entry, 'published') ?? '').trim() || undefined,
      extra: { authors: authors.slice(0, 6), moreAuthors: Math.max(0, authors.length - 6), categories },
    });
  }
  return items;
}

/** Build an arXiv API query: words AND-ed across title/abstract, optional category. */
export function arxivQuery(words: string, category?: string): string {
  const terms = words.trim().split(/\s+/).filter(Boolean).map(w => `all:${w.replace(/[^\p{L}\p{N}._-]/gu, '')}`).filter(t => t !== 'all:');
  const parts = [...terms, ...(category ? [`cat:${category}`] : [])];
  return parts.join(' AND ');
}

// ─── fetchers ──────────────────────────────────────────────────────────────

/** Today's items of one daily source (network). */
export async function fetchDailySource(source: Exclude<FeedSource, 'arxiv'>, now = new Date()): Promise<FeedItem[]> {
  switch (source) {
    case 'ainews': {
      // Daily issues only count while fresh; an old unsent issue is not news.
      const fresh = now.getTime() - 3 * 86_400_000;
      return parseAinewsRss(await get('https://news.smol.ai/rss.xml', 'application/rss+xml'))
        .filter(i => i.publishedAt && Date.parse(i.publishedAt) >= fresh).slice(0, 3);
    }
    case 'hn':
      return parseHnFrontPage(await get('https://hn.algolia.com/api/v1/search?tags=front_page&hitsPerPage=30', 'application/json')).slice(0, 20);
    case 'papers': {
      // HF fills a day's list during that day (UTC); yesterday is complete.
      for (const back of [1, 2]) {
        const day = new Date(now.getTime() - back * 86_400_000).toISOString().slice(0, 10);
        const items = parseHfDailyPapers(await get(`https://huggingface.co/api/daily_papers?date=${day}&limit=100`, 'application/json'));
        if (items.length) return items.slice(0, 15);
      }
      return [];
    }
    case 'github':
      return parseGithubTrending(await get('https://github.com/trending?since=daily', 'text/html'));
  }
}

export async function searchArxiv(words: string, opts: { max?: number; category?: string; sort?: 'relevance' | 'date' } = {}): Promise<FeedItem[]> {
  const query = arxivQuery(words, opts.category);
  if (!query) throw new Error('empty arXiv query');
  const max = Math.max(1, Math.min(50, Math.floor(opts.max ?? 10)));
  const sortBy = opts.sort === 'date' ? 'submittedDate' : 'relevance';
  const url = `https://export.arxiv.org/api/query?search_query=${encodeURIComponent(query)}&start=0&max_results=${max}&sortBy=${sortBy}&sortOrder=descending`;
  return parseArxivAtom(await get(url, 'application/atom+xml'));
}

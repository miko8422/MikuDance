// `miku-runtime manager news …` — manager_bot's X news tool. Collection itself is
// the user's twitter-daily-digest project (twscrape + their X session); this
// layer archives results in news.sqlite and tracks what was delivered.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { defaultNewsPath, NewsStore, type DigestFile, type NewsPost, type StoredTweet } from './news.js';
import { FEED_SOURCES, fetchDailySource, searchArxiv, type FeedItem, type FeedSource } from './feeds.js';

export const DEFAULT_NEWS_PROJECT = join(homedir(), '.mikubot', 'chat-workspace', 'twitter-daily-digest');

const USAGE = `miku-runtime manager news — X (Twitter) news for manager_bot

  collect [--json]                 run today's digest, archive it, print picks not yet delivered
  posted <run-id>                  the brief for this run was sent (marks its picks delivered)
  search "<query>" [--live] [--days N] [--limit N] [--latest] [--json]
                                   archive search; --live queries X now and archives the results
  recent [--days N] [--topic ID] [--author HANDLE] [--limit N] [--json]
  status                           archive size, last run, delivery state
  config --project DIR             where the twitter-daily-digest project lives`;

interface Args { positional: string[]; flags: Map<string, string | true>; }

function flag(args: Args, name: string): string | undefined {
  const v = args.flags.get(name);
  return typeof v === 'string' ? v : undefined;
}

function print(json: boolean, value: unknown, text: string): void {
  process.stdout.write(json ? `${JSON.stringify(value, null, 2)}\n` : `${text}\n`);
}

function projectDir(store: NewsStore): string {
  return store.getSetting('project') ?? DEFAULT_NEWS_PROJECT;
}

function python(project: string): string {
  const venv = join(project, '.venv', 'bin', 'python');
  if (!existsSync(venv)) throw new Error(`no Python venv at ${venv}; set up the digest project first`);
  return venv;
}

function run(cmd: string, args: string[], cwd: string, timeoutMs: number): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error(`timed out after ${Math.round(timeoutMs / 1000)}s`)); }, timeoutMs);
    child.stdout.on('data', c => { stdout += String(c); });
    child.stderr.on('data', c => { stderr = (stderr + String(c)).slice(-4000); });
    child.on('error', err => { clearTimeout(timer); reject(err); });
    child.on('exit', code => { clearTimeout(timer); resolveRun({ code: code ?? 1, stdout, stderr }); });
  });
}

/** Today's date in the digest's configured timezone (its output files use it). */
function digestDate(project: string, now = new Date()): string {
  let zone = 'Asia/Tokyo';
  try { zone = JSON.parse(readFileSync(join(project, 'config.json'), 'utf8')).timezone ?? zone; } catch { /* default */ }
  return new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

function topicNames(project: string): Map<string, string> {
  try {
    const cfg = JSON.parse(readFileSync(join(project, 'config.json'), 'utf8')) as { search_topics?: Array<{ id: string; name?: string }> };
    return new Map((cfg.search_topics ?? []).map(t => [t.id, t.name ?? t.id]));
  } catch { return new Map(); }
}

function ago(iso: string): string {
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

function oneLine(text: string | undefined, max: number): string {
  const t = (text ?? '').replace(/https:\/\/t\.co\/\S+/g, '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

export function formatPost(p: NewsPost | StoredTweet, textMax = 280): string {
  const m = p.metrics ?? {};
  const lines = [`- @${p.author} · ${ago(p.created_at)} · ❤${m.like_count ?? 0} 🔁${m.retweet_count ?? 0} — ${oneLine(p.text, textMax) || '(media / link only)'}`];
  if (p.quote) lines.push(`  ↳ quoting @${p.quote.author}: ${oneLine(p.quote.text, 160)}`);
  if (p.link_preview?.title) lines.push(`  ↳ link: ${oneLine(p.link_preview.title, 120)}`);
  const extra = (p.links ?? []).filter(l => /arxiv\.org|github\.com|huggingface\.co/.test(l)).slice(0, 2);
  lines.push(`  ${p.url}${extra.length ? ` · ${extra.join(' · ')}` : ''}`);
  return lines.join('\n');
}

/** Run the X digest collector once and archive it as a daily run. */
export async function collectXDigest(store: NewsStore): Promise<{ runId: string; date: string; file: DigestFile; counts: { total: number; selected: number } }> {
  const project = projectDir(store);
  const date = digestDate(project);
  const md = join(project, 'output', `${date}.md`);
  const res = await run(python(project), ['x_digest.py', '--output', md], project, 60 * 60_000);
  // x_digest: 0 ok, 2 nothing collected, 1 config/session problem.
  if (res.code !== 0 && res.code !== 2) throw new Error(`digest failed (exit ${res.code}): ${res.stderr.trim().split('\n').slice(-3).join(' | ') || 'no output'}`);
  const file = JSON.parse(readFileSync(md.replace(/\.md$/, '.json'), 'utf8')) as DigestFile;
  const runId = `daily-${date}-${Date.now().toString(36)}`;
  const counts = store.ingestDigest(runId, date, file);
  return { runId, date, file, counts };
}

/** Group picks by topic name / watched account (the order a brief uses). */
export function groupPicks(store: NewsStore, picks: Array<StoredTweet & { section: string }>): Map<string, Array<StoredTweet & { section: string }>> {
  const names = topicNames(projectDir(store));
  const bySection = new Map<string, Array<StoredTweet & { section: string }>>();
  for (const p of picks) {
    const key = p.section === 'accounts' ? `@${p.author}` : names.get(p.matched_topics?.[0] ?? '') ?? (p.matched_topics?.[0] || 'other');
    bySection.set(key, [...(bySection.get(key) ?? []), p]);
  }
  return bySection;
}

async function cmdCollect(store: NewsStore, args: Args): Promise<number> {
  const { runId, date, file, counts } = await collectXDigest(store);
  const picks = store.unposted(runId);
  const pending = store.pendingRuns(runId);
  const bySection = groupPicks(store, picks);
  const topicKeys = [...bySection.keys()].filter(k => !k.startsWith('@'));
  const accountKeys = [...bySection.keys()].filter(k => k.startsWith('@'));
  const text = [
    `X digest ${date} — run ${runId}`,
    `collected ${file.search.length} search + ${file.accounts.length} account posts; ${counts.selected} picked by the digest, ${picks.length} not delivered before.`,
    file.notices?.length ? `⚠ collection notices: ${file.notices.join('; ')}` : undefined,
    pending.length ? `⚠ earlier briefs never marked sent: ${pending.map(r => r.runId).join(', ')} (their picks are included again if still selected)` : undefined,
    '',
    topicKeys.length ? '## By topic' : undefined,
    ...topicKeys.flatMap(k => [`### ${k}`, ...bySection.get(k)!.map(p => formatPost(p))]),
    accountKeys.length ? '\n## Watched accounts' : undefined,
    ...accountKeys.flatMap(k => [`### ${k}`, ...bySection.get(k)!.map(p => formatPost(p))]),
    picks.length === 0 ? 'Nothing new to deliver today.' : undefined,
    '',
    `After the brief is sent: miku-runtime manager news posted ${runId}`,
  ].filter(v => v !== undefined).join('\n');
  print(args.flags.has('--json'), { ok: true, runId, date, counts, picks, notices: file.notices ?? [], pendingRuns: pending }, text);
  return 0;
}

async function cmdSearch(store: NewsStore, args: Args): Promise<number> {
  const query = args.positional.join(' ').trim();
  if (!query) throw new Error('usage: miku-runtime manager news search "<query>" [--live]');
  const days = Number(flag(args, '--days') ?? 7);
  const limit = Number(flag(args, '--limit') ?? 20);
  const json = args.flags.has('--json');
  if (args.flags.has('--live')) {
    const project = projectDir(store);
    const pyArgs = ['x_search.py', query, '--days', String(days), '--limit', String(limit), ...(args.flags.has('--latest') ? ['--latest'] : [])];
    const res = await run(python(project), pyArgs, project, 3 * 60_000);
    let body: { ok: boolean; error?: string; posts?: NewsPost[] };
    try { body = JSON.parse(res.stdout); } catch { throw new Error(`live search failed (exit ${res.code}): ${res.stderr.trim().split('\n').pop() ?? ''}`); }
    if (!body.ok) throw new Error(`live search failed: ${body.error}`);
    const posts = body.posts ?? [];
    store.ingestSearch(posts);
    print(json, { ok: true, live: true, query, posts }, posts.length
      ? `Live X results for "${query}" (last ${days}d, ${posts.length}):\n${posts.map(p => formatPost(p)).join('\n')}`
      : `No live X results for "${query}" in the last ${days}d.`);
    return 0;
  }
  const hits = store.search(query, { days, limit });
  print(json, { ok: true, live: false, query, posts: hits }, hits.length
    ? `Archive results for "${query}" (last ${days}d, ${hits.length}):\n${hits.map(p => `${formatPost(p)}${p.postedAt ? '\n  (already sent to the user)' : ''}`).join('\n')}`
    : `Nothing in the archive for "${query}" in the last ${days}d — try --live to search X now.`);
  return 0;
}

async function cmdRecent(store: NewsStore, args: Args): Promise<number> {
  const hits = store.search('', {
    days: Number(flag(args, '--days') ?? 1),
    limit: Number(flag(args, '--limit') ?? 30),
    topic: flag(args, '--topic'),
    author: flag(args, '--author'),
  });
  print(args.flags.has('--json'), { ok: true, posts: hits }, hits.length ? hits.map(p => formatPost(p, 200)).join('\n') : 'Nothing archived for that window.');
  return 0;
}

// ─── other sources ───────────────────────────────────────────────────────────

const FEEDS_USAGE = `miku-runtime manager feeds — AINews / Hacker News / papers / GitHub Trending (one block each)

  collect [--source ainews,hn,papers,github] [--json]   fetch, archive, print undelivered items per source
  posted <run-id>                                        the feed messages for this run were sent`;

const ARXIV_USAGE = `miku-runtime manager arxiv search "<words>" [--max N] [--category cs.CL] [--recent] [--json]
  words are AND-ed over title + abstract; --recent sorts newest first instead of by relevance`;

export function formatFeedItem(item: FeedItem): string {
  const x = item.extra ?? {};
  const date = item.publishedAt ? item.publishedAt.slice(0, 10) : undefined;
  switch (item.source) {
    case 'ainews':
      return `- ${item.title}${date ? ` (${date})` : ''}\n  ${item.summary ?? ''}\n  ${item.url}`;
    case 'hn':
      return `- [${item.score ?? 0} pts · ${String(x.comments ?? 0)} comments] ${item.title}\n  ${item.url}${x.discussion && x.discussion !== item.url ? ` · discussion ${String(x.discussion)}` : ''}`;
    case 'papers':
      return `- [⬆${item.score ?? 0}] ${item.title}\n  ${item.summary ?? ''}\n  ${item.url} · ${String(x.hf ?? '')}`;
    case 'github':
      return `- ${item.title} (${item.score !== undefined ? `+${item.score}★ today, ` : ''}${x.stars !== undefined ? `${Number(x.stars).toLocaleString('en-US')}★` : ''}${x.language ? `, ${String(x.language)}` : ''}) — ${item.summary ?? ''}\n  ${item.url}`;
    case 'arxiv': {
      const authors = Array.isArray(x.authors) ? (x.authors as string[]).join(', ') + (Number(x.moreAuthors) ? ` +${String(x.moreAuthors)}` : '') : '';
      return `- ${item.title} (${date ?? '?'}; ${authors})\n  ${item.summary ?? ''}\n  ${item.url}`;
    }
  }
}

/** Fetch the daily feeds once and archive them as one run; per-source errors don't stop the others. */
export async function collectFeeds(store: NewsStore, sources: Array<Exclude<FeedSource, 'arxiv'>> = FEED_SOURCES.map(f => f.id)): Promise<{ runId: string; errors: Partial<Record<string, string>> }> {
  const runId = `feeds-${new Date().toISOString().slice(0, 10)}-${Date.now().toString(36)}`;
  const errors: Partial<Record<string, string>> = {};
  await Promise.all(sources.map(async source => {
    try { store.ingestFeed(runId, source, await fetchDailySource(source)); }
    catch (err) { errors[source] = err instanceof Error ? err.message : String(err); }
  }));
  // Make sure the run exists even if every source failed.
  store.ingestFeed(runId, sources[0]!, []);
  return { runId, errors };
}

async function cmdFeeds(store: NewsStore, args: Args): Promise<number> {
  const sub = args.positional.shift();
  const json = args.flags.has('--json');
  if (sub === 'posted') {
    const runId = args.positional[0];
    if (!runId) throw new Error('usage: miku-runtime manager feeds posted <run-id>');
    const n = store.markFeedPosted(runId);
    print(json, { ok: true, runId, delivered: n }, `marked ${n} feed items of ${runId} as delivered.`);
    return 0;
  }
  if (sub !== 'collect') { process.stdout.write(`${FEEDS_USAGE}\n`); return sub ? 2 : 0; }
  const wanted = (flag(args, '--source') ?? FEED_SOURCES.map(f => f.id).join(',')).split(',').map(x => x.trim());
  const sources = FEED_SOURCES.filter(f => wanted.includes(f.id));
  if (!sources.length) throw new Error(`unknown --source; choose from ${FEED_SOURCES.map(f => f.id).join(', ')}`);
  const { runId, errors } = await collectFeeds(store, sources.map(f => f.id));
  const blocks = sources.map(src => {
    const items = errors[src.id] ? [] : store.unpostedFeed(runId, src.id, src.reshowAfterDays);
    const note = src.id === 'ainews' && !items.length && !errors[src.id]
      ? `no new issue (latest: ${store.latestFeedItem('ainews')?.publishedAt?.slice(0, 10) ?? 'none'})` : undefined;
    return { source: src.id, name: src.name, items, error: errors[src.id], note };
  });
  const text = [
    `Feeds run ${runId} — one block per source; keep them separate.`,
    ...blocks.map(b => [
      `\n===== ${b.name} [${b.source}] =====`,
      b.error ? `⚠ fetch failed: ${b.error}` : b.items.length ? b.items.map(formatFeedItem).join('\n') : (b.note ?? 'nothing new'),
    ].join('\n')),
    `\nAfter the feed messages are sent: miku-runtime manager feeds posted ${runId}`,
  ].join('\n');
  print(json, { ok: true, runId, blocks }, text);
  return 0;
}

async function cmdArxiv(store: NewsStore, args: Args): Promise<number> {
  const sub = args.positional.shift();
  if (sub !== 'search') { process.stdout.write(`${ARXIV_USAGE}\n`); return sub ? 2 : 0; }
  const words = args.positional.join(' ').trim();
  if (!words) throw new Error('usage: miku-runtime manager arxiv search "<words>"');
  const items = await searchArxiv(words, {
    max: Number(flag(args, '--max') ?? 10),
    category: flag(args, '--category'),
    sort: args.flags.has('--recent') ? 'date' : 'relevance',
  });
  for (const item of items) store.upsertFeedItem(item);
  print(args.flags.has('--json'), { ok: true, query: words, items },
    items.length ? `arXiv results for "${words}" (${items.length}):\n${items.map(formatFeedItem).join('\n')}` : `No arXiv results for "${words}".`);
  return 0;
}

export async function cmdSources(kind: 'feeds' | 'arxiv', args: Args, dataDir: string): Promise<number> {
  const store = new NewsStore(defaultNewsPath(dataDir));
  try { return kind === 'feeds' ? await cmdFeeds(store, args) : await cmdArxiv(store, args); }
  finally { store.close(); }
}

export async function cmdNews(args: Args, dataDir: string): Promise<number> {
  const sub = args.positional.shift();
  if (!sub || sub === 'help') { process.stdout.write(`${USAGE}\n`); return 0; }
  const store = new NewsStore(defaultNewsPath(dataDir));
  try {
    switch (sub) {
      case 'collect': return await cmdCollect(store, args);
      case 'posted': {
        const runId = args.positional[0];
        if (!runId) throw new Error('usage: miku-runtime manager news posted <run-id>');
        const n = store.markPosted(runId, flag(args, '--message'));
        print(args.flags.has('--json'), { ok: true, runId, delivered: n }, `marked ${n} tweets of ${runId} as delivered.`);
        return 0;
      }
      case 'search': return await cmdSearch(store, args);
      case 'recent': return await cmdRecent(store, args);
      case 'status': {
        const s = store.stats();
        print(args.flags.has('--json'), { ok: true, project: projectDir(store), ...s },
          `archive: ${s.tweets} tweets, ${s.runs} daily runs, ${s.posted} delivered\nproject: ${projectDir(store)}\nlast run: ${s.lastRun ? `${s.lastRun.runId} (${s.lastRun.postedAt ? 'brief sent' : 'brief NOT marked sent'})` : 'none'}`);
        return 0;
      }
      case 'config': {
        const dir = flag(args, '--project');
        if (!dir) throw new Error('usage: miku-runtime manager news config --project DIR');
        store.setSetting('project', resolve(dir));
        print(false, {}, `news project → ${resolve(dir)}`);
        return 0;
      }
      default:
        throw new Error(`unknown news subcommand: ${sub}\n\n${USAGE}`);
    }
  } finally { store.close(); }
}

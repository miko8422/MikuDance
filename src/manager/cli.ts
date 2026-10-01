// `botmux manager …` — the tool manager_bot uses to inspect, launch, link and
// close sessions across every bot. Also usable by hand from a terminal.
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { resolveBotmuxDataDir } from '../core/data-dir.js';
import { resolveBotsConfigFile } from '../core/config-dir.js';
import { fetchDaemonIpc } from '../core/daemon-ipc-auth.js';
import { findOnlineDaemon, type OnlineDaemonInfo } from '../utils/daemon-discovery.js';
import type { TriggerRequest, TriggerResponse } from '../services/trigger-types.js';
import { defaultRegistryPath, isDirectory, ManagerRegistry, type RegistrySession } from './registry.js';
import { syncRegistry, type DaemonSyncResult } from './sync.js';
import { renderManagerAgentsMd } from './agents-md.js';
import { isValidRoleProfileId, listRoleProfileEntries, listRoleProfiles, writeRoleProfileEntry } from '../services/role-profile-store.js';

const USAGE = `botmux manager — manage Codex sessions across bots (manager_bot's tool)

  list [--project P] [--cwd DIR] [--alive] [--closed-days N] [--json]
  show <ref> [--json]                 ref = session-id prefix or words from title/task
  launch --cwd DIR (--task TEXT | --task-file F) [--title T]
         [--model M] [--reasoning-effort E] [--again] [--json]
  link <ref> [--json]                 print the session's web-terminal link
  close <ref> [--json]
  watch <ref> [--note TEXT] [--chat-id oc_…]   alert the user (urgent) when it finishes / closes / needs them
  unwatch <ref>
  watches [--all] [--json]
  news …                             X (Twitter) digest, archive and live search (botmux manager news help)
  feeds …                            AINews / Hacker News / papers / GitHub Trending, one block each
  arxiv search "<words>"             search arXiv papers
  project list [--json] | project set DIR NAME | project alias NAME NICKNAME
  sync [--json]
  setup --env-file F [--executor APP_ID] [--role-cards DIR] [--role PROFILE] [--keep-executor-feishu]`;

// ─── args ────────────────────────────────────────────────────────────────────

interface Args { positional: string[]; flags: Map<string, string | true>; }

const VALUE_FLAGS = new Set(['--project', '--cwd', '--closed-days', '--task', '--task-file', '--title', '--model',
  '--reasoning-effort', '--env-file', '--executor', '--role-cards', '--role', '--note', '--chat-id',
  '--days', '--limit', '--topic', '--author', '--message', '--source', '--max', '--category']);

export function parseManagerArgs(argv: readonly string[]): Args | { error: string } {
  const out: Args = { positional: [], flags: new Map() };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (!token.startsWith('--')) { out.positional.push(token); continue; }
    const eq = token.indexOf('=');
    const name = eq > 0 ? token.slice(0, eq) : token;
    if (VALUE_FLAGS.has(name)) {
      const value = eq > 0 ? token.slice(eq + 1) : argv[++i];
      if (value === undefined) return { error: `${name} requires a value` };
      out.flags.set(name, value);
    } else {
      out.flags.set(name, true);
    }
  }
  return out;
}

function flag(args: Args, name: string): string | undefined {
  const v = args.flags.get(name);
  return typeof v === 'string' ? v : undefined;
}

// ─── environment ─────────────────────────────────────────────────────────────

function dataDir(): string {
  const resolved = process.env.SESSION_DATA_DIR ?? resolveBotmuxDataDir();
  process.env.SESSION_DATA_DIR = resolved;
  return resolved;
}

interface BotEntry { larkAppId: string; manager?: boolean; managerExecutor?: string; [key: string]: unknown }

function botsConfigPath(): string {
  return process.env.BOTS_CONFIG ? resolve(process.env.BOTS_CONFIG) : resolveBotsConfigFile();
}

function readBots(): BotEntry[] {
  const parsed = JSON.parse(readFileSync(botsConfigPath(), 'utf8')) as unknown;
  const list = Array.isArray(parsed) ? parsed : (parsed as { bots?: unknown })?.bots;
  if (!Array.isArray(list)) throw new Error('bots.json has no bot list');
  return list as BotEntry[];
}

function managerBot(bots: BotEntry[]): BotEntry | undefined {
  const own = process.env.BOTMUX_LARK_APP_ID;
  const managers = bots.filter(b => b.manager === true);
  return managers.find(b => b.larkAppId === own) ?? (managers.length === 1 ? managers[0] : undefined);
}

function executorId(bots: BotEntry[]): string {
  const mgr = managerBot(bots);
  if (mgr?.managerExecutor) return mgr.managerExecutor;
  const others = bots.filter(b => b.manager !== true);
  if (others.length === 1) return others[0]!.larkAppId;
  throw new Error('cannot tell which bot runs launched sessions; set managerExecutor on the manager bot in bots.json');
}

function daemonFor(larkAppId: string): OnlineDaemonInfo {
  const d = findOnlineDaemon(larkAppId, dataDir());
  if (!d) throw new Error(`bot ${larkAppId} is not online (is botmux running?)`);
  return d;
}

async function ipc(daemon: OnlineDaemonInfo, method: 'GET' | 'POST', path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const response = await fetchDaemonIpc(daemon.ipcPort, path, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  return { status: response.status, body: await response.json().catch(() => ({ ok: false, error: `HTTP ${response.status}` })) };
}

function openRegistry(): ManagerRegistry {
  return new ManagerRegistry(defaultRegistryPath(dataDir()));
}

// ─── formatting ──────────────────────────────────────────────────────────────

function ago(ms: number | undefined, now = Date.now()): string {
  if (!ms) return '?';
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

function oneLine(text: string | undefined, max = 140): string {
  if (!text) return '';
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function sessionLine(s: RegistrySession): string {
  const mark = s.alive ? '●' : '○';
  const state = s.alive ? s.runtime ?? 'alive' : `closed ${ago(s.closedAt)}`;
  const label = oneLine(s.title || s.originalTask, 60) || '(untitled)';
  const parts = [`${mark} ${s.sessionId.slice(0, 8)} [${state}] ${label}`];
  if (s.originalTask && oneLine(s.originalTask, 60) !== label) parts.push(`   task: ${oneLine(s.originalTask)}`);
  if (s.latestRequest) parts.push(`   latest request (${ago(s.latestRequestAt)}): ${oneLine(s.latestRequest)}`);
  if (s.alive && s.todos) parts.push(`   todos: ${s.todos.done}/${s.todos.total}${s.todos.current ? ` — now: ${oneLine(s.todos.current, 80)}` : ''}`);
  if (s.attention) parts.push(`   ⚠ needs you: ${oneLine(s.attention)}`);
  return parts.join('\n');
}

function renderGrouped(sessions: RegistrySession[]): string {
  if (sessions.length === 0) return 'No sessions match.';
  const byProject = new Map<string, Map<string, RegistrySession[]>>();
  for (const s of sessions) {
    const project = s.project ?? '(no folder)';
    const folders = byProject.get(project) ?? new Map<string, RegistrySession[]>();
    const cwd = s.cwd ?? '(unknown folder)';
    folders.set(cwd, [...(folders.get(cwd) ?? []), s]);
    byProject.set(project, folders);
  }
  const out: string[] = [];
  for (const [project, folders] of byProject) {
    const all = [...folders.values()].flat();
    const alive = all.filter(s => s.alive).length;
    out.push(`📁 ${project} — ${alive} alive, ${all.length - alive} closed`);
    for (const [cwd, list] of folders) {
      out.push(`  ${cwd}`);
      for (const s of list) out.push(sessionLine(s).split('\n').map(l => `    ${l}`).join('\n'));
    }
  }
  return out.join('\n');
}

function syncNote(results: DaemonSyncResult[]): string {
  const failed = results.filter(r => !r.ok);
  if (results.length === 0) return '⚠ no botmux daemon is online — showing the last known registry state.';
  if (failed.length === 0) return '';
  return `⚠ could not refresh ${failed.map(f => `${f.botName ?? f.larkAppId} (${f.error})`).join(', ')} — their rows may be stale.`;
}

function print(json: boolean, value: unknown, text: string): void {
  process.stdout.write(json ? `${JSON.stringify(value, null, 2)}\n` : `${text}\n`);
}

function resolveRef(registry: ManagerRegistry, ref: string | undefined): RegistrySession {
  if (!ref) throw new Error('missing session reference');
  const { match, candidates } = registry.find(ref);
  if (match) return match;
  if (candidates.length === 0) throw new Error(`no session matches "${ref}"`);
  throw new Error(`"${ref}" is ambiguous:\n${candidates.map(sessionLine).join('\n')}`);
}

// ─── commands ────────────────────────────────────────────────────────────────

async function cmdList(args: Args): Promise<number> {
  const registry = openRegistry();
  try {
    const synced = await syncRegistry(registry, dataDir());
    const days = Number(flag(args, '--closed-days') ?? 7);
    const cwd = flag(args, '--cwd');
    const sessions = registry.list({
      project: flag(args, '--project'),
      cwd: cwd ? resolve(expandHome(cwd)) : undefined,
      alive: args.flags.has('--alive') ? true : undefined,
      closedSince: Number.isFinite(days) && days >= 0 ? Date.now() - days * 86_400_000 : undefined,
    });
    const note = syncNote(synced);
    print(args.flags.has('--json'), { ok: true, sync: synced, sessions }, [renderGrouped(sessions), note].filter(Boolean).join('\n\n'));
    return 0;
  } finally { registry.close(); }
}

async function cmdShow(args: Args): Promise<number> {
  const registry = openRegistry();
  try {
    const synced = await syncRegistry(registry, dataDir());
    const s = resolveRef(registry, args.positional[0]);
    const text = [
      `${s.alive ? '●' : '○'} ${s.title || '(untitled)'}  [${s.alive ? s.runtime ?? 'alive' : 'closed'}]`,
      `session: ${s.sessionId}  bot: ${s.larkAppId}  cli: ${s.cliId ?? '?'}`,
      `project: ${s.project ?? '?'}  folder: ${s.cwd ?? '?'}`,
      `started: ${s.createdAt ? new Date(s.createdAt).toISOString() : '?'}  last activity: ${ago(s.lastActivityAt)}${s.closedAt ? `  closed: ${ago(s.closedAt)}` : ''}`,
      s.launchedBy ? `launched by: ${s.launchedBy}` : undefined,
      s.originalTask ? `\noriginal task:\n${s.originalTask}` : undefined,
      s.latestRequest ? `\nlatest request (${ago(s.latestRequestAt)}):\n${s.latestRequest}` : undefined,
      s.latestReply ? `\nlatest reply (${ago(s.latestReplyAt)}):\n${oneLine(s.latestReply, 1200)}` : undefined,
      s.todos ? `\ntodos: ${s.todos.done}/${s.todos.total}${s.todos.current ? ` — now: ${s.todos.current}` : ''}` : undefined,
      s.attention ? `⚠ needs you: ${s.attention}` : undefined,
      syncNote(synced) || undefined,
    ].filter(Boolean).join('\n');
    print(args.flags.has('--json'), { ok: true, session: s }, text);
    return 0;
  } finally { registry.close(); }
}

function expandHome(p: string): string {
  return p === '~' ? homedir() : p.startsWith('~/') ? join(homedir(), p.slice(2)) : p;
}

function buildTrigger(daemon: OnlineDaemonInfo, sessionId: string, requestId: string, prompt: string, title: string, opts: { model?: string; reasoningEffort?: string }): TriggerRequest {
  return {
    source: { type: 'headless', connectorId: 'botmux-manager', requestId, receivedAt: new Date().toISOString() },
    target: { kind: 'turn', botId: daemon.larkAppId, sessionId },
    envelope: { format: 'botmux.headless.v1', sourceName: 'botmux manager', trusted: false, payload: { prompt }, rawText: prompt },
    instruction: prompt,
    presentation: { title },
    options: {
      asyncReturnSessionId: true,
      ...(opts.model ? { model: opts.model } : {}),
      ...(opts.reasoningEffort ? { reasoningEffort: opts.reasoningEffort as never } : {}),
    },
  } as TriggerRequest;
}

/** Poll the session's owner daemon until its web terminal is up, then return
 *  the writable URL. manager_bot is single-owner, so the link goes straight
 *  into the private chat reply. */
async function terminalLink(daemon: OnlineDaemonInfo, sessionId: string, timeoutMs: number): Promise<{ url?: string; error?: string }> {
  const deadline = Date.now() + timeoutMs;
  let last = 'terminal not ready yet';
  for (;;) {
    const r = await ipc(daemon, 'GET', `/api/sessions/${encodeURIComponent(sessionId)}/write-link`).catch(err => ({ status: 0, body: { error: String(err) } }));
    if (r.status === 200 && typeof r.body?.url === 'string') return { url: r.body.url };
    last = String(r.body?.error ?? `HTTP ${r.status}`);
    if (last === 'terminal_unsupported' || last === 'session_not_active' || Date.now() >= deadline) return { error: last };
    await new Promise(res => setTimeout(res, 1500));
  }
}

async function cmdLaunch(args: Args): Promise<number> {
  const json = args.flags.has('--json');
  const rawCwd = flag(args, '--cwd');
  if (!rawCwd) throw new Error('--cwd is required');
  const cwd = resolve(expandHome(rawCwd));
  if (!isDirectory(cwd)) throw new Error(`folder does not exist: ${cwd}`);
  const taskFile = flag(args, '--task-file');
  const task = (taskFile ? readFileSync(taskFile, 'utf8') : flag(args, '--task') ?? '').trim();
  if (!task) throw new Error('--task (or --task-file) is required');
  const title = (flag(args, '--title') ?? task.split('\n')[0]!).trim().slice(0, 80);

  const bots = readBots();
  const executor = daemonFor(executorId(bots));
  const registry = openRegistry();
  try {
    await syncRegistry(registry, dataDir());
    const { project } = registry.resolveProject(cwd);
    const aliveHere = registry.list({ cwd, alive: true });
    // Guard against an accidental double launch (e.g. a retried command).
    const duplicate = aliveHere.find(s => s.originalTask === task && s.createdAt && Date.now() - s.createdAt < 10 * 60_000);
    if (duplicate && !args.flags.has('--again')) {
      throw new Error(`an identical task was launched ${ago(duplicate.createdAt)} in this folder (session ${duplicate.sessionId.slice(0, 8)}); pass --again to launch another`);
    }

    const created = await ipc(executor, 'POST', '/api/headless/sessions', {
      title, workingDir: cwd,
      ...(flag(args, '--model') ? { model: flag(args, '--model') } : {}),
      ...(flag(args, '--reasoning-effort') ? { reasoningEffort: flag(args, '--reasoning-effort') } : {}),
    });
    if (!created.body?.ok) throw new Error(`could not create session: ${created.body?.error ?? `HTTP ${created.status}`}`);
    const sessionId = String(created.body.sessionId);
    const headlessId = String(created.body.headlessId);
    registry.recordLaunch({
      sessionId, larkAppId: executor.larkAppId, cliId: executor.cliId, cwd, title, task,
      launchedBy: process.env.BOTMUX_SESSION_ID ? `manager:${process.env.BOTMUX_SESSION_ID}` : 'cli',
    });
    const trigger = await ipc(executor, 'POST', '/api/trigger', buildTrigger(executor, sessionId, headlessId, task, title, {
      model: flag(args, '--model'), reasoningEffort: flag(args, '--reasoning-effort'),
    }));
    const triggered = trigger.body as TriggerResponse & { ok?: boolean };
    if (!triggered?.ok) throw new Error(`session ${sessionId.slice(0, 8)} created but the task was not delivered: ${triggered?.error ?? `HTTP ${trigger.status}`}`);

    const link = await terminalLink(executor, sessionId, 90_000);

    const others = aliveHere.filter(s => s.sessionId !== sessionId);
    const text = [
      `✅ launched ${sessionId.slice(0, 8)} "${title}"`,
      `project: ${project}  folder: ${cwd}`,
      link.url ? `web terminal: ${link.url}` : `⚠ no terminal link yet (${link.error}); retry with: botmux manager link ${sessionId.slice(0, 8)}`,
      others.length
        ? `\nAlready alive in this folder (${others.length}):\n${others.map(sessionLine).join('\n')}`
        : '\nNo other alive sessions in this folder.',
    ].join('\n');
    print(json, { ok: true, sessionId, project, cwd, title, terminalUrl: link.url, linkError: link.error, aliveInFolder: others }, text);
    return 0;
  } finally { registry.close(); }
}

async function cmdLink(args: Args): Promise<number> {
  const registry = openRegistry();
  try {
    await syncRegistry(registry, dataDir());
    const s = resolveRef(registry, args.positional[0]);
    if (!s.alive) throw new Error(`session ${s.sessionId.slice(0, 8)} is closed; it has no terminal`);
    const link = await terminalLink(daemonFor(s.larkAppId), s.sessionId, 30_000);
    if (!link.url) throw new Error(`no terminal link for ${s.sessionId.slice(0, 8)}: ${link.error}`);
    print(args.flags.has('--json'), { ok: true, sessionId: s.sessionId, terminalUrl: link.url }, `web terminal for ${s.sessionId.slice(0, 8)} "${s.title ?? ''}": ${link.url}`);
    return 0;
  } finally { registry.close(); }
}

async function cmdClose(args: Args): Promise<number> {
  const registry = openRegistry();
  try {
    await syncRegistry(registry, dataDir());
    const s = resolveRef(registry, args.positional[0]);
    if (!s.alive) {
      print(args.flags.has('--json'), { ok: true, sessionId: s.sessionId, alreadyClosed: true }, `${s.sessionId.slice(0, 8)} is already closed.`);
      return 0;
    }
    const r = await ipc(daemonFor(s.larkAppId), 'POST', `/api/sessions/${encodeURIComponent(s.sessionId)}/close`, {});
    if (!r.body?.ok) throw new Error(`close failed: ${r.body?.error ?? `HTTP ${r.status}`}`);
    registry.markClosed(s.sessionId);
    print(args.flags.has('--json'), { ok: true, sessionId: s.sessionId }, `closed ${s.sessionId.slice(0, 8)} "${s.title ?? ''}".`);
    return 0;
  } finally { registry.close(); }
}

async function cmdWatch(args: Args): Promise<number> {
  const bots = readBots();
  const mgr = managerBot(bots);
  if (!mgr) throw new Error('no manager bot configured (manager: true in bots.json)');
  const chatId = flag(args, '--chat-id') ?? (process.env.BOTMUX_LARK_APP_ID === mgr.larkAppId ? process.env.BOTMUX_CHAT_ID : undefined);
  if (!chatId || !/^oc_[A-Za-z0-9_-]+$/.test(chatId)) throw new Error('run this from manager_bot\'s chat, or pass --chat-id oc_… (the chat to alert)');
  const registry = openRegistry();
  try {
    await syncRegistry(registry, dataDir());
    const s = resolveRef(registry, args.positional[0]);
    if (!s.alive) throw new Error(`session ${s.sessionId.slice(0, 8)} is already closed`);
    registry.addWatch({ watchId: randomUUID(), sessionId: s.sessionId, managerAppId: mgr.larkAppId, chatId, note: flag(args, '--note') });
    const now = s.runtime === 'working' || s.runtime === 'starting' || s.runtime === 'analyzing'
      ? 'it is working now'
      : `it is ${s.runtime ?? 'idle'} now — the alert fires after its next finished turn`;
    print(args.flags.has('--json'), { ok: true, sessionId: s.sessionId, runtime: s.runtime },
      `👁 watching ${s.sessionId.slice(0, 8)} "${s.title ?? ''}" (${now}). You'll get an urgent alert when it finishes, closes, or needs the user.`);
    return 0;
  } finally { registry.close(); }
}

async function cmdUnwatch(args: Args): Promise<number> {
  const registry = openRegistry();
  try {
    const s = resolveRef(registry, args.positional[0]);
    const n = registry.cancelWatch(s.sessionId);
    print(args.flags.has('--json'), { ok: true, cancelled: n }, n ? `stopped watching ${s.sessionId.slice(0, 8)}.` : `${s.sessionId.slice(0, 8)} was not being watched.`);
    return 0;
  } finally { registry.close(); }
}

async function cmdWatches(args: Args): Promise<number> {
  const registry = openRegistry();
  try {
    const watches = registry.listWatches(args.flags.has('--all') ? undefined : 'active');
    const text = watches.length === 0 ? 'No active watches.' : watches.map(w => {
      const s = registry.get(w.sessionId);
      const head = `${w.status === 'active' ? '👁' : w.status === 'fired' ? '🔔' : '·'} ${w.sessionId.slice(0, 8)} "${s?.title ?? ''}" — ${w.status}${w.firedKind ? ` (${w.firedKind}, ${ago(w.firedAt)})` : ` since ${ago(w.createdAt)}`}`;
      return [head, w.note ? `   note: ${w.note}` : undefined, w.delivery ? `   delivery: ${w.delivery}` : undefined].filter(Boolean).join('\n');
    }).join('\n');
    print(args.flags.has('--json'), { ok: true, watches }, text);
    return 0;
  } finally { registry.close(); }
}

async function cmdProject(args: Args): Promise<number> {
  const sub = args.positional[0] ?? 'list';
  const registry = openRegistry();
  try {
    if (sub === 'list') {
      await syncRegistry(registry, dataDir());
      const projects = registry.listProjects();
      const text = projects.length === 0 ? 'No projects yet.' : projects.map(p =>
        `📁 ${p.project}${p.aliases.length ? ` (aka ${p.aliases.join(', ')})` : ''} — ${p.alive} alive, ${p.closed} closed, last activity ${ago(p.lastActivityAt)}\n${p.folders.map(f => `    ${f}`).join('\n')}`).join('\n');
      print(args.flags.has('--json'), { ok: true, projects }, text);
      return 0;
    }
    if (sub === 'set') {
      const [, dir, name] = args.positional;
      if (!dir || !name) throw new Error('usage: botmux manager project set DIR NAME');
      registry.setProject(resolve(expandHome(dir)), name);
      print(args.flags.has('--json'), { ok: true }, `folder ${resolve(expandHome(dir))} → project ${name}`);
      return 0;
    }
    if (sub === 'alias') {
      const [, name, nick] = args.positional;
      if (!name || !nick) throw new Error('usage: botmux manager project alias NAME NICKNAME');
      registry.addAlias(registry.canonicalProject(name) ?? name, nick);
      print(args.flags.has('--json'), { ok: true }, `"${nick}" now refers to project ${registry.canonicalProject(name) ?? name}`);
      return 0;
    }
    throw new Error(`unknown project subcommand: ${sub}`);
  } finally { registry.close(); }
}

async function cmdSync(args: Args): Promise<number> {
  const registry = openRegistry();
  try {
    const results = await syncRegistry(registry, dataDir());
    print(args.flags.has('--json'), { ok: true, results }, results.map(r => `${r.ok ? '✓' : '✗'} ${r.botName ?? r.larkAppId}${r.manager ? ' (manager, skipped)' : ''}${r.ok ? ` ${r.sessions ?? 0} sessions${r.missing ? `, ${r.missing} gone` : ''}` : ` ${r.error}`}`).join('\n') || 'no daemon online');
    return results.every(r => r.ok) ? 0 : 1;
  } finally { registry.close(); }
}

// ─── setup ───────────────────────────────────────────────────────────────────

export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    let value = m[2]!;
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    out[m[1]!] = value;
  }
  return out;
}

export function managerWorkspaceDir(): string {
  return join(homedir(), '.botmux', 'manager', 'workspace');
}

async function cmdSetup(args: Args): Promise<number> {
  const envFile = flag(args, '--env-file');
  if (!envFile) throw new Error('--env-file is required (it must define MANAGER_APP_ID and MANAGER_APP_SECRET)');
  const env = parseEnvFile(readFileSync(envFile, 'utf8'));
  const appId = env.MANAGER_APP_ID?.trim();
  const secret = env.MANAGER_APP_SECRET?.trim();
  if (!appId || !secret) throw new Error(`${envFile} must define MANAGER_APP_ID and MANAGER_APP_SECRET`);

  const path = botsConfigPath();
  const raw = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  const bots = (Array.isArray(raw) ? raw : (raw as { bots?: BotEntry[] }).bots) as BotEntry[] | undefined;
  if (!Array.isArray(bots)) throw new Error('bots.json has no bot list');
  const executorAppId = flag(args, '--executor')
    ?? (() => {
      const others = bots.filter(b => b.larkAppId !== appId && b.manager !== true);
      if (others.length !== 1) throw new Error('pass --executor <appId>: cannot pick the executor bot automatically');
      return others[0]!.larkAppId;
    })();
  const executor = bots.find(b => b.larkAppId === executorAppId);
  if (!executor) throw new Error(`executor ${executorAppId} is not in bots.json`);
  if (executorAppId === appId) throw new Error('the manager bot and the executor must be different bots');

  const workspace = managerWorkspaceDir();
  mkdirSync(workspace, { recursive: true, mode: 0o700 });
  writeFileSync(join(workspace, 'AGENTS.md'), renderManagerAgentsMd());
  const roles = installRoleCards(dataDir(), appId, resolve(flag(args, '--role-cards') ?? 'role_cards'), flag(args, '--role'));

  const backup = `${path}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  copyFileSync(path, backup);
  let mgr = bots.find(b => b.larkAppId === appId);
  if (!mgr) {
    mgr = { larkAppId: appId };
    bots.push(mgr);
  }
  Object.assign(mgr, {
    larkAppSecret: secret,
    cliId: 'codex',
    ...(executor.cliPathOverride ? { cliPathOverride: executor.cliPathOverride } : {}),
    defaultWorkingDir: workspace,
    ...(Array.isArray(executor.allowedUsers) && mgr.allowedUsers === undefined ? { allowedUsers: executor.allowedUsers } : {}),
    // Chat-like replies: no live streaming status card per turn.
    disableStreamingCard: true,
    // manager_bot is a chat bot only; don't enable the VC meeting agent by default.
    ...(mgr.vcMeetingAgent === undefined ? { vcMeetingAgent: { enabled: false } } : {}),
    manager: true,
    managerExecutor: executorAppId,
  });
  // The executor must never talk to the user in Feishu: run it core-only.
  if (!args.flags.has('--keep-executor-feishu')) executor.apiOnly = true;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(raw, null, 2)}\n`, { mode: 0o600 });

  process.stdout.write([
    `✓ manager bot ${appId} → cwd ${workspace} (AGENTS.md written)`,
    `✓ role profiles for the manager: ${roles.installed.join(', ') || '(none)'}${roles.skipped.length ? ` — skipped: ${roles.skipped.join(', ')}` : ''}`,
    roles.active ? `✓ active role: ${roles.active} (switch per chat in Dashboard → role profiles, or re-run setup --role)` : '· active role unchanged',
    `✓ executor ${executorAppId}${executor.apiOnly ? ' set to apiOnly (no Feishu connection)' : ' keeps its Feishu connection'}`,
    `✓ bots.json updated (backup: ${backup})`,
    'Next: bun run build && bun run daemon:restart',
  ].join('\n') + '\n');
  return 0;
}

/**
 * Install every card in `dir` as a botmux role profile for the manager bot, and
 * make `activeId` (if given, or `default` when the bot has no role yet) its
 * bot-wide role. A card's profile id is its file name when that is a valid id;
 * otherwise the id of an existing profile holding the same text (e.g. 夏目.txt
 * → natsume); otherwise it is skipped.
 */
export function installRoleCards(dir: string, larkAppId: string, source: string, activeId?: string): { installed: string[]; skipped: string[]; active?: string } {
  const installed: string[] = [];
  const skipped: string[] = [];
  if (!existsSync(source)) return { installed, skipped: [`${source} (missing)`] };
  const existing = listRoleProfiles(dir).flatMap(p => listRoleProfileEntries(dir, p.profileId));
  const contents = new Map<string, string>();
  for (const file of readdirSync(source).sort()) {
    const content = readFileSync(join(source, file), 'utf8').trim();
    if (!content) continue;
    const stem = file.replace(/\.[^.]+$/, '');
    const id = isValidRoleProfileId(stem) ? stem : existing.find(e => e.content.trim() === content)?.profileId;
    if (!id) { skipped.push(`${file} (rename to an ASCII name)`); continue; }
    writeRoleProfileEntry(dir, id, larkAppId, content);
    contents.set(id, content);
    installed.push(id);
  }
  const rolePath = join(dir, 'team-roles', `${larkAppId}.md`);
  const target = activeId ?? (existsSync(rolePath) ? undefined : 'default');
  if (target) {
    const content = contents.get(target);
    if (!content) throw new Error(`role "${target}" is not one of: ${installed.join(', ')}`);
    mkdirSync(dirname(rolePath), { recursive: true });
    writeFileSync(rolePath, `${content}\n`);
  }
  return { installed, skipped, active: target };
}

// ─── entry ───────────────────────────────────────────────────────────────────

export async function cmdManager(argv: readonly string[]): Promise<number> {
  const sub = argv[0];
  if (!sub || sub === 'help' || sub === '--help' || sub === '-h') {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const args = parseManagerArgs(argv.slice(1));
  const json = argv.includes('--json');
  if ('error' in args) {
    process.stderr.write(`botmux manager: ${args.error}\n`);
    return 2;
  }
  try {
    switch (sub) {
      case 'list': case 'ls': return await cmdList(args);
      case 'show': return await cmdShow(args);
      case 'launch': return await cmdLaunch(args);
      case 'link': return await cmdLink(args);
      case 'close': return await cmdClose(args);
      case 'watch': return await cmdWatch(args);
      case 'unwatch': return await cmdUnwatch(args);
      case 'watches': return await cmdWatches(args);
      case 'news': {
        const { cmdNews } = await import('./news-cli.js');
        return await cmdNews(args, dataDir());
      }
      case 'feeds':
      case 'arxiv': {
        const { cmdSources } = await import('./news-cli.js');
        return await cmdSources(sub, args, dataDir());
      }
      case 'project': case 'projects': return await cmdProject(args);
      case 'sync': return await cmdSync(args);
      case 'setup': return await cmdSetup(args);
      default:
        process.stderr.write(`botmux manager: unknown subcommand ${sub}\n\n${USAGE}\n`);
        return 2;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (json) process.stdout.write(`${JSON.stringify({ ok: false, error: message })}\n`);
    else process.stderr.write(`botmux manager: ${message}\n`);
    return 1;
  }
}

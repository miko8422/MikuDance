/** Manager CLI backed exclusively by the MikuBot Runtime API. */
import { existsSync, readFileSync, readdirSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { ManagerUser, UserStore } from './users.js';
import { RuntimeHttpClient, type ProviderProfile, type SessionRecord } from '../runtime/index.js';
import { isValidRoleProfileId, listRoleProfiles, listRoleProfileEntries, writeRoleProfileEntry } from '../services/role-profile-store.js';

export interface Args { positional: string[]; flags: Map<string, string | true>; }

const VALUE_FLAGS = new Set([
  '--project', '--cwd', '--closed-days', '--task', '--task-file', '--title', '--model', '--reasoning-effort',
  '--env-file', '--role-cards', '--role', '--note', '--chat-id', '--limit', '--topic', '--contact', '--name',
  '--roots', '--as', '--time', '--blocks', '--add', '--remove', '--chat', '--notify', '--cli', '--actor', '--provider',
]);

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
    } else out.flags.set(name, true);
  }
  return out;
}

function flag(args: Args, name: string): string | undefined {
  const value = args.flags.get(name);
  return typeof value === 'string' ? value : undefined;
}

export function parseEnvFile(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) continue;
    let value = match[2]!.trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    env[match[1]!] = value;
  }
  return env;
}

export interface Caller { user?: ManagerUser; admin: boolean; scoped: boolean; }

export function resolveCaller(args: Args, users: UserStore, env: NodeJS.ProcessEnv = process.env): Caller {
  if (env.MIKUBOT_SESSION_ID) throw new Error('miku-runtime manager can only be used from ManagerBot or a host terminal');
  const as = flag(args, '--as');
  if (as) {
    const user = users.get(as);
    if (!user) throw new Error(`unknown user: ${as}`);
    return { user, admin: false, scoped: true };
  }
  const chatId = env.MIKUBOT_CHAT_ID;
  if (chatId) {
    const user = users.byChat(chatId);
    if (user) return { user, admin: user.role === 'admin', scoped: true };
  }
  return { admin: true, scoped: false };
}

function dataDir(): string {
  return resolve(process.env.MIKUBOT_RUNTIME_DATA_DIR ?? join(homedir(), '.mikubot'));
}

function renderSession(session: SessionRecord): string {
  const task = typeof session.metadata?.task === 'string' ? session.metadata.task : session.title ?? '';
  return `${session.state === 'closed' ? '○' : '●'} ${session.id.slice(0, 12)} [${session.state}] ${task}`;
}

function findSession(sessions: SessionRecord[], ref: string): SessionRecord {
  const matches = sessions.filter(session => session.id === ref || session.id.startsWith(ref) || (session.title ?? '').toLowerCase().includes(ref.toLowerCase()) || String(session.metadata?.task ?? '').toLowerCase().includes(ref.toLowerCase()));
  if (matches.length === 0) throw new Error(`no session matches "${ref}"`);
  if (matches.length > 1) throw new Error(`"${ref}" is ambiguous`);
  return matches[0]!;
}

const USAGE = `miku-runtime manager

  list [--alive]
  show <session>
  launch --cwd DIR --task TEXT [--title TITLE] [--provider codex|claude|agy] [--model MODEL]
  link <session>
  close <session>
  observe <session>
  control <session> --message TEXT [--mode queue|steer|interrupt]
  watch <session> [--note TEXT]
  model [--provider codex|claude|agy] [--model MODEL]
  sync
  setup --env-file FILE`;

export async function cmdManager(argv: readonly string[], client = new RuntimeHttpClient()): Promise<number> {
  const parsed = parseManagerArgs(argv);
  if ('error' in parsed) throw new Error(parsed.error);
  const [sub = 'help', ...rest] = parsed.positional;
  const args = { ...parsed, positional: rest };
  if (sub === 'help' || sub === '--help') { console.log(USAGE); return 0; }
  if (sub === 'list' || sub === 'sync') {
    let sessions = await client.listSessions();
    if (args.flags.has('--alive')) sessions = sessions.filter(session => !['closed', 'archived', 'failed'].includes(session.state));
    console.log(sessions.length ? sessions.map(renderSession).join('\n') : 'No sessions.');
    return 0;
  }
  if (sub === 'show' || sub === 'observe' || sub === 'link' || sub === 'close' || sub === 'control' || sub === 'watch') {
    const ref = args.positional[0];
    if (!ref) throw new Error(`${sub} requires a session reference`);
    const session = findSession(await client.listSessions(), ref);
    if (sub === 'show') {
      console.log(JSON.stringify({ session, archive: await client.archive(session.id), events: await client.events(session.id) }, null, 2));
    } else if (sub === 'observe') {
      console.log(await client.observe(session.id));
    } else if (sub === 'link') {
      console.log(JSON.stringify(await client.terminalGrant(session.id, 'manager', ['read', 'write']), null, 2));
    } else if (sub === 'close') {
      console.log(JSON.stringify(await client.close(session.id), null, 2));
    } else if (sub === 'control') {
      const message = flag(args, '--message');
      if (!message) throw new Error('control requires --message');
      console.log(JSON.stringify(await client.control(session.id, (flag(args, '--mode') ?? 'queue') as 'queue' | 'steer' | 'interrupt', message), null, 2));
    } else {
      const note = flag(args, '--note');
      console.log(JSON.stringify(await client.input({ source: 'manager-cli', conversationId: session.id, actorId: 'manager', structuredIntent: { command: 'watch', sessionId: session.id, note } }), null, 2));
    }
    return 0;
  }
  if (sub === 'launch') {
    const cwd = flag(args, '--cwd');
    const task = flag(args, '--task') ?? (flag(args, '--task-file') ? readFileSync(resolve(flag(args, '--task-file')!), 'utf8') : undefined);
    if (!cwd || !task) throw new Error('launch requires --cwd and --task');
    const provider = (flag(args, '--provider') ?? flag(args, '--cli') ?? 'codex') as ProviderProfile['provider'];
    const profile: ProviderProfile = { provider, model: flag(args, '--model') ?? 'default', toolsProfile: 'worker', mcpProfile: 'worker', skillsProfile: 'worker', contextBudget: 16_000 };
    console.log(JSON.stringify(await client.launchWorker({ cwd: resolve(cwd), task, title: flag(args, '--title'), provider: profile }), null, 2));
    return 0;
  }
  if (sub === 'model') {
    const provider = (flag(args, '--provider') ?? 'codex') as ProviderProfile['provider'];
    const model = flag(args, '--model') ?? 'default';
    console.log(JSON.stringify(await client.switchManagerProfile({ provider, model, toolsProfile: 'manager', mcpProfile: 'manager', skillsProfile: 'manager', contextBudget: 16_000 }), null, 2));
    return 0;
  }
  if (sub === 'setup') {
    const envFile = flag(args, '--env-file');
    if (!envFile || !existsSync(envFile)) throw new Error('setup requires --env-file FILE');
    Object.assign(process.env, parseEnvFile(readFileSync(envFile, 'utf8')));
    console.log(JSON.stringify({ ok: true, runtime: process.env.MIKUBOT_RUNTIME_URL ?? 'http://127.0.0.1:8768' }));
    return 0;
  }
  throw new Error(`unknown manager command: ${sub}\n\n${USAGE}`);
}

export function installRoleCards(dir: string, runtimeId: string, source: string, activeId?: string): { installed: string[]; skipped: string[]; active?: string } {
  const installed: string[] = [];
  const skipped: string[] = [];
  const sourceDir = resolve(source);
  if (!existsSync(sourceDir)) return { installed, skipped: [`${sourceDir} (missing)`] };
  const existing = listRoleProfiles(dir).flatMap(profile => listRoleProfileEntries(dir, profile.profileId));
  const contents = new Map<string, string>();
  for (const name of readdirSync(sourceDir).sort()) {
    const path = join(sourceDir, name);
    const content = readFileSync(path, 'utf8').trim();
    if (!content) continue;
    const stem = name.replace(/\.[^.]+$/, '');
    const id = isValidRoleProfileId(stem) ? stem : existing.find(entry => entry.content.trim() === content)?.profileId;
    if (!id) { skipped.push(`${name} (rename to an ASCII name)`); continue; }
    writeRoleProfileEntry(dir, id, runtimeId, content);
    contents.set(id, content);
    installed.push(id);
  }
  const rolePath = join(dir, 'team-roles', `${runtimeId}.md`);
  const target = activeId ?? (existsSync(rolePath) ? undefined : 'default');
  if (target) {
    const content = contents.get(target);
    if (!content) throw new Error(`role "${target}" is not one of: ${installed.join(', ')}`);
    mkdirSync(dirname(rolePath), { recursive: true });
    writeFileSync(rolePath, `${content}\n`);
  }
  return { installed, skipped, active: target };
}

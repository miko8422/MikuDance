import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { UserStore } from '../src/manager/users.js';
import { MemoryStore } from '../src/manager/memory.js';
import { DEFAULT_RETENTION, EpochStore, decide } from '../src/manager/lifecycle.js';
import { codeModelFor, handleManagerCommand, managerCommandName, type CatalogModel, type CommandCaller, type CommandDeps } from '../src/manager/commands.js';
import { resolveSessionLaunchModel, setSessionModelPreference } from '../src/core/session-model.js';

const dirs: string[] = [];
let prevHome: string | undefined;
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  if (prevHome === undefined) delete process.env.MIKUBOT_MANAGER_HOME; else process.env.MIKUBOT_MANAGER_HOME = prevHome;
  setSessionModelPreference(undefined);
});

const CATALOG: CatalogModel[] = [
  { slug: 'gpt-a', name: 'A', listed: true, efforts: ['low', 'medium', 'high'] },
  { slug: 'gpt-b', name: 'B', listed: true, efforts: ['low', 'medium', 'high'] },
];

function setup(opts: { live?: { busy: boolean } } = {}) {
  const d = mkdtempSync(join(tmpdir(), 'mgr-cmd-'));
  dirs.push(d);
  prevHome = process.env.MIKUBOT_MANAGER_HOME;
  process.env.MIKUBOT_MANAGER_HOME = join(d, 'home');
  const db = join(d, 'db.sqlite');
  const users = new UserStore(db);
  const memory = new MemoryStore(db);
  const epochs = new EpochStore(db);
  const admin = users.add({ userId: 'boss', contact: 'on_boss', role: 'admin' });
  const alice = users.add({ userId: 'alice', contact: 'on_alice' });
  const bob = users.add({ userId: 'bob', contact: 'on_bob' });
  const group = users.addGroup({ groupId: 'infra', chatId: 'oc_infra' });
  users.update('infra', { settings: { ...group.settings, notify: ['alice'] } });
  const restarts: string[] = [];
  const live = opts.live ? { sessionId: 'sess-1', busy: opts.live.busy, createdAt: 0 } : undefined;
  if (live) epochs.ensure({ sessionId: 'sess-1', userId: 'alice', chatId: 'oc_alice', startedAt: 0, config: DEFAULT_RETENTION, now: 0 });
  const deps: CommandDeps = {
    users, memory, epochs,
    registry: () => { throw new Error('not needed'); },
    catalog: () => CATALOG,
    chatCli: 'codex',
    live: () => live,
    restartLive: async () => { restarts.push('restart'); return true; },
    trackLive: () => {},
    refreshFolder: () => {},
    now: () => 1000,
  };
  const as = (profileId: string, senderId?: string, isAdmin = false): CommandCaller => ({
    profile: users.get(profileId)!, sender: senderId ? users.get(senderId) : undefined, isAdmin,
  });
  const run = async (text: string, c: CommandCaller) => {
    const out = await handleManagerCommand(text, c, deps);
    return out.kind === 'reply' ? out.text : 'PASS';
  };
  return { users, epochs, deps, admin, alice, bob, as, run, restarts };
}

describe('manager commands', () => {
  it('only claims its own commands', () => {
    expect(managerCommandName('/model gpt-a')).toBe('/model');
    expect(managerCommandName('/compact')).toBeUndefined();
    expect(managerCommandName('hello /model')).toBeUndefined();
    expect(managerCommandName('/models')).toBe('/models');
  });

  it('lets a member pick their own chat model and switches the live conversation', async () => {
    const t = setup({ live: { busy: false } });
    const reply = await t.run('/model gpt-b high', t.as('alice', 'alice'));
    expect(reply).toContain('已经切过去了');
    expect(t.users.get('alice')!.settings.models?.chat).toEqual({ model: 'gpt-b', effort: 'high' });
    expect(t.restarts).toEqual(['restart']);
    await t.run('/model reset', t.as('alice', 'alice'));
    expect(t.users.get('alice')!.settings.models?.chat).toBeUndefined();
  });

  it('does not restart a conversation that is mid-answer', async () => {
    const t = setup({ live: { busy: true } });
    expect(await t.run('/model gpt-a', t.as('alice', 'alice'))).toContain('/new');
    expect(t.restarts).toEqual([]);
  });

  it('rejects unknown models and unsupported efforts', async () => {
    const t = setup();
    expect(await t.run('/model gpt-zzz', t.as('alice', 'alice'))).toContain('不认识');
    expect(await t.run('/model gpt-a turbo', t.as('alice', 'alice'))).toContain('强度只能是');
    expect(t.users.get('alice')!.settings.models).toBeUndefined();
  });

  it('enforces the admin model allow-list for members but not admins', async () => {
    const t = setup();
    expect(await t.run('/models allow gpt-a', t.as('alice', 'alice'))).toContain('只有管理员');
    expect(await t.run('/models allow gpt-a', t.as('boss', 'boss', true))).toContain('gpt-a');
    expect(await t.run('/model gpt-b', t.as('alice', 'alice'))).toContain('只开放了');
    expect(await t.run('/model gpt-a', t.as('alice', 'alice'))).toContain('gpt-a');
    expect(await t.run('/model gpt-b', t.as('boss', 'boss', true))).toContain('gpt-b');
    await t.run('/models allow any', t.as('boss', 'boss', true));
    expect(await t.run('/model gpt-b', t.as('alice', 'alice'))).toContain('gpt-b');
  });

  it('in a group only the notify list and admins change settings; anyone can read', async () => {
    const t = setup();
    expect(await t.run('/model gpt-a', t.as('infra', 'bob'))).toContain('提醒名单');
    expect(await t.run('/model gpt-a', t.as('infra'))).toContain('提醒名单');
    expect(await t.run('/model gpt-a', t.as('infra', 'alice'))).toContain('gpt-a');
    expect(await t.run('/model', t.as('infra', 'bob'))).toContain('gpt-a');
    expect(await t.run('/digest off', t.as('infra', 'bob'))).toContain('提醒名单');
  });

  it('sets coding-session defaults per CLI, used by launch', async () => {
    const t = setup();
    expect(await t.run('/model code gpt-a low', t.as('alice', 'alice'))).toContain('codex');
    expect(codeModelFor(t.users.get('alice'), 'codex')).toEqual({ model: 'gpt-a', effort: 'low' });
    await t.run('/model code claude-code sonnet', t.as('alice', 'alice'));
    expect(codeModelFor(t.users.get('alice'), 'claude-code')).toEqual({ model: 'sonnet' });
    await t.run('/model code reset', t.as('alice', 'alice'));
    expect(codeModelFor(t.users.get('alice'), 'codex')).toBeUndefined();
  });

  it('keeps team commands and other profiles admin-only', async () => {
    const t = setup();
    expect(await t.run('/users', t.as('alice', 'alice'))).toContain('管理员');
    expect(await t.run('/users', t.as('boss', 'boss', true))).toContain('alice');
    expect(await t.run('/model for bob gpt-a', t.as('alice', 'alice'))).toContain('只有管理员');
    expect(await t.run('/model for bob gpt-a', t.as('boss', 'boss', true))).toContain('bob');
    expect(t.users.get('bob')!.settings.models?.chat?.model).toBe('gpt-a');
    expect(await t.run('/mcp', t.as('alice', 'alice'))).toContain('只有管理员');
    expect(await t.run('/mcp', t.as('boss', 'boss', true))).toBe('PASS');
  });

  it('shows admins the admin commands in /help, and members not', async () => {
    const t = setup();
    expect(await t.run('/help', t.as('alice', 'alice'))).not.toContain('/users');
    expect(await t.run('/help', t.as('boss', 'boss', true))).toContain('/users');
  });

  it('/new asks the lifecycle to rotate as soon as the conversation is idle', async () => {
    const t = setup({ live: { busy: false } });
    expect(await t.run('/new', t.as('alice', 'alice'))).toContain('换新对话');
    const epoch = t.epochs.get('sess-1')!;
    expect(epoch.rotateRequested).toBe(true);
    // Not yet due by the clock, nothing said yet: still rotates.
    expect(decide(epoch, { alive: true, busy: false, stats: { answered: false, requestLength: 0, executionSeconds: 0 } }, 1)).toEqual({ kind: 'rotate' });
    expect(decide(epoch, { alive: true, busy: true, stats: { answered: true, requestLength: 0, executionSeconds: 0 } }, 1)).toEqual({ kind: 'none' });
    const idle = setup();
    expect(await idle.run('/clear', idle.as('bob', 'bob'))).toContain('没有进行中的对话');
  });
});

describe('per-chat model preference', () => {
  it('outranks the bot model but not an explicit per-trigger override', () => {
    setSessionModelPreference((appId, chatId) => appId === 'mgr' && chatId === 'oc_a' ? { model: 'gpt-b' } : undefined);
    const ds = { larkAppId: 'mgr', session: { chatId: 'oc_a', cliId: 'codex' as const } };
    expect(resolveSessionLaunchModel(ds, { cliId: 'codex', model: 'gpt-a' })).toBe('gpt-b');
    expect(resolveSessionLaunchModel({ ...ds, spawnModelOverride: 'gpt-x' }, { cliId: 'codex', model: 'gpt-a' })).toBe('gpt-x');
    expect(resolveSessionLaunchModel({ larkAppId: 'other', session: { chatId: 'oc_a' } }, { cliId: 'codex', model: 'gpt-a' })).toBe('gpt-a');
  });
});

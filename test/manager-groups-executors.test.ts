import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { UserStore, userFolder } from '../src/manager/users.js';
import { groupIngress, __resetIngressNotices, type IngressDeps } from '../src/manager/ingress.js';
import { ensureExecutor, executorAppId, executorEntry, removeExecutors, type ExecutorDeps } from '../src/manager/executors.js';
import { ManagerRegistry } from '../src/manager/registry.js';
import { renderUserAgentsMd } from '../src/manager/agents-md.js';
import { curatorPrompt } from '../src/manager/curator.js';

const dirs: string[] = [];
let prevHome: string | undefined;
beforeEach(() => { __resetIngressNotices(); prevHome = process.env.MIKUBOT_MANAGER_HOME; });
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  if (prevHome === undefined) delete process.env.MIKUBOT_MANAGER_HOME; else process.env.MIKUBOT_MANAGER_HOME = prevHome;
});
function tmp() { const d = mkdtempSync(join(tmpdir(), 'mgr-grp-')); dirs.push(d); process.env.MIKUBOT_MANAGER_HOME = join(d, 'manager'); return d; }

describe('group profiles', () => {
  it('registers a group as one shared profile, separate from member matching', () => {
    const root = tmp();
    const users = new UserStore(join(root, 'db.sqlite'));
    users.notePendingChat('oc_team', 'Infra team');
    const g = users.addGroup({ groupId: 'infra', chatId: 'oc_team', name: 'Infra team', roots: [join(root, 'w/infra')] });
    expect(g).toMatchObject({ kind: 'group', dmChatId: 'oc_team', userId: 'infra' });
    expect(users.pendingChats()).toEqual([]);
    expect(users.byChat('oc_team')?.userId).toBe('infra');
    expect(users.matchSender({ openId: 'oc_team' })).toBeUndefined();
    expect(() => users.addGroup({ groupId: 'infra2', chatId: 'oc_team' })).toThrow(/already registered/);
    expect(() => users.addGroup({ groupId: 'x', chatId: 'not-a-chat' })).toThrow();
  });

  it('lets a registered group in (binding its chat) and records unregistered ones', async () => {
    const root = tmp();
    const users = new UserStore(join(root, 'db.sqlite'));
    users.addGroup({ groupId: 'infra', chatId: 'oc_team', name: 'Infra' });
    const notices: string[] = []; const bindings = new Map<string, string>();
    const deps: IngressDeps = {
      users, resolveContacts: async () => new Map(),
      currentBinding: c => bindings.get(c), bindChat: async (c, f) => { bindings.set(c, f); },
      prepareFolder: u => userFolder(u), notify: async t => { notices.push(t); },
      chatName: async () => 'Random chat', now: () => 1,
    };
    const ok = await groupIngress('oc_team', deps);
    expect(ok.allowed).toBe(true);
    expect(bindings.get('oc_team')).toBe(userFolder(users.get('infra')!));
    expect((await groupIngress('oc_other', deps)).allowed).toBe(false);
    expect(notices[0]).toContain('miku-runtime manager groups add <群名-id> --chat oc_other');
    expect(users.pendingChats()).toMatchObject([{ chatId: 'oc_other', name: 'Random chat' }]);
  });

  it('words the rules and the curator for a group', () => {
    expect(renderUserAgentsMd({ kind: 'group', name: 'Infra', role: 'member', memory: '', roots: [] })).toContain('You are serving the group chat **Infra**');
    expect(curatorPrompt({ kind: 'group', userName: 'Infra', memories: [], conversation: [{ role: 'user', text: 'hi', at: 1 }] }))
      .toContain('do not record personal details about individual members');
  });
});

describe('per-profile executors', () => {
  function setup() {
    const root = tmp();
    const botsPath = join(root, 'bots.json');
    writeFileSync(botsPath, JSON.stringify([{ larkAppId: 'cli_exec', apiOnly: true, cliId: 'codex', cliPathOverride: '/opt/codex' }]));
    const users = new UserStore(join(root, 'db.sqlite'));
    mkdirSync(join(root, 'w/alice/repo'), { recursive: true });
    users.add({ userId: 'alice', contact: 'on_a', roots: [join(root, 'w/alice'), join(root, 'w/shared')] });
    const online = new Set<string>();
    const calls: string[] = [];
    const deps: ExecutorDeps = {
      botsPath, users,
      startBot: async id => { calls.push(`start:${id}`); online.add(id); },
      restartBot: async id => { calls.push(`restart:${id}`); online.add(id); },
      isOnline: id => online.has(id), sleep: async () => {},
    };
    return { root, botsPath, users, deps, calls };
  }

  it('creates a sandboxed apiOnly executor limited to the profile folders, once', async () => {
    const t = setup();
    const id = await ensureExecutor(t.users.get('alice')!, 'codex', t.deps);
    expect(id).toBe(executorAppId('alice', 'codex'));
    const entry = JSON.parse(readFileSync(t.botsPath, 'utf8')).find((b: { larkAppId: string }) => b.larkAppId === id);
    expect(entry).toMatchObject({ apiOnly: true, cliId: 'codex', sandbox: true, codexAuthSync: 'shared', cliPathOverride: '/opt/codex' });
    expect(entry.defaultWorkingDir).toContain('w/alice');
    expect(entry.sandboxPaths.readWrite[0]).toContain('w/shared');
    expect(t.users.get('alice')!.settings.executors).toEqual({ codex: id });
    await ensureExecutor(t.users.get('alice')!, 'codex', t.deps);
    expect(t.calls).toEqual([`start:${id}`]);
  });

  it('restarts the executor when the folders change, and removes it on unregister', async () => {
    const t = setup();
    const id = await ensureExecutor(t.users.get('alice')!, 'codex', t.deps);
    const updated = t.users.update('alice', { roots: [join(t.root, 'w/alice')] });
    await ensureExecutor(updated, 'codex', t.deps);
    expect(t.calls).toEqual([`start:${id}`, `restart:${id}`]);
    expect(await removeExecutors(t.users.get('alice')!, t.botsPath)).toEqual([id]);
    expect(JSON.parse(readFileSync(t.botsPath, 'utf8')).map((b: { larkAppId: string }) => b.larkAppId)).toEqual(['cli_exec']);
  });

  it('refuses a profile without any workspace folder', () => {
    expect(() => executorEntry({ userId: 'x', roots: [] } as never, 'codex')).toThrow(/no workspace folder/);
  });
});

describe('ownership and audit', () => {
  it('stamps sessions of a profile executor with its owner and keeps an audit trail', () => {
    const root = tmp();
    const r = new ManagerRegistry(join(root, 'reg.sqlite'));
    r.applyDigest('local_alice_codex', [{ sessionId: 's1', larkAppId: 'local_alice_codex', runtime: 'idle', alive: true, headless: true, workingDir: root }], 1, 'alice');
    r.applyDigest('cli_exec', [{ sessionId: 's2', larkAppId: 'cli_exec', runtime: 'idle', alive: true, headless: true, workingDir: root }], 1);
    expect(r.list({ owner: 'alice' }).map(s => s.sessionId)).toEqual(['s1']);
    expect(r.find('s2', 'alice').match).toBeUndefined();
    r.audit('alice', 'launch', 's1', 'x');
    r.audit('bob', 'close', 's9', undefined, false);
    expect(r.auditLog({ actor: 'alice' })).toMatchObject([{ action: 'launch', target: 's1', ok: true }]);
    expect(r.auditLog().map(a => a.actor)).toEqual(['bob', 'alice']);
  });
});

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { UserStore, isInsideRoots, userFolder } from '../src/manager/users.js';
import { managerIngress, UNREGISTERED_TEXT, __resetIngressNotices, type IngressDeps } from '../src/manager/ingress.js';
import { MemoryStore } from '../src/manager/memory.js';
import { EpochStore } from '../src/manager/lifecycle.js';
import { writeUserFolder } from '../src/manager/workspace.js';
import { parseManagerArgs, resolveCaller } from '../src/manager/cli.js';

const dirs: string[] = [];
let prevHome: string | undefined;
beforeEach(() => { __resetIngressNotices(); prevHome = process.env.MIKUBOT_MANAGER_HOME; });
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  if (prevHome === undefined) delete process.env.MIKUBOT_MANAGER_HOME; else process.env.MIKUBOT_MANAGER_HOME = prevHome;
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'mgr-users-')); dirs.push(root);
  process.env.MIKUBOT_MANAGER_HOME = join(root, 'manager');
  const db = join(root, 'registry.sqlite');
  return { root, db, users: new UserStore(db), memory: new MemoryStore(db), epochs: new EpochStore(db) };
}

describe('users', () => {
  it('adds, matches by union_id / open_id and keeps one DM chat per user', () => {
    const { users, root } = fixture();
    users.add({ userId: 'alice', name: 'Alice', contact: 'alice@corp.com', roots: [join(root, 'work/alice')] });
    users.add({ userId: 'bob', contact: 'on_bob' });
    expect(() => users.add({ userId: 'Bad Id', contact: 'x' })).toThrow();
    expect(users.matchSender({ unionId: 'on_bob' })?.userId).toBe('bob');
    expect(users.unresolved().map(u => u.userId)).toEqual(['alice']);
    users.bindIdentity('alice', { openId: 'ou_a', unionId: 'on_alice', dmChatId: 'oc_1' });
    expect(users.byChat('oc_1')?.userId).toBe('alice');
    users.bindIdentity('bob', { dmChatId: 'oc_1' });
    expect(users.byChat('oc_1')?.userId).toBe('bob');
    expect(users.get('alice')?.dmChatId).toBeUndefined();
  });

  it('checks workspace roots without prefix tricks', () => {
    expect(isInsideRoots('/w/alice/repo', ['/w/alice'])).toBe(true);
    expect(isInsideRoots('/w/alice', ['/w/alice'])).toBe(true);
    expect(isInsideRoots('/w/alice2/repo', ['/w/alice'])).toBe(false);
    expect(isInsideRoots('/w/bob/repo', ['/w/alice'])).toBe(false);
  });

  it('writes a private folder with instructions for each CLI, memory and handoff', () => {
    const { users, memory, epochs, root } = fixture();
    const u = users.add({ userId: 'alice', name: 'Alice', contact: 'on_a', roots: [join(root, 'work/alice')] });
    memory.add('alice', 'preferences', 'Prefers short answers', 'user');
    epochs.saveHandoff('alice', 's1', '**Summary:** we compared two repos');
    const folder = writeUserFolder(u, { dataDir: root, memory, epochs });
    expect(folder).toBe(userFolder(u));
    for (const f of ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md']) {
      const text = readFileSync(join(folder, f), 'utf8');
      expect(text).toContain('You are serving **Alice**');
      expect(text).toContain('Prefers short answers');
      expect(text).toContain('we compared two repos');
    }
    expect(existsSync(join(folder, 'memory', 'MEMORY.md'))).toBe(true);
    expect(existsSync(join(root, 'work/alice'))).toBe(true);
  });
});

describe('ManagerBot front door', () => {
  function deps(f: ReturnType<typeof fixture>, over: Partial<IngressDeps> = {}) {
    const notices: string[] = [];
    const bindings = new Map<string, string>();
    let now = 1000;
    const d: IngressDeps = {
      users: f.users,
      resolveContacts: async (contacts) => new Map(contacts.map(c => [c, c === 'alice@corp.com' ? 'ou_alice' : 'ou_other'])),
      currentBinding: (chat) => bindings.get(chat),
      bindChat: async (chat, folder) => { bindings.set(chat, folder); },
      prepareFolder: (user) => writeUserFolder(user, { dataDir: f.root, memory: f.memory, epochs: f.epochs }),
      notify: async (t) => { notices.push(t); },
      now: () => now,
      ...over,
    };
    return { d, notices, bindings, advance: (ms: number) => { now += ms; } };
  }

  it('refuses strangers once per hour and never binds their chat', async () => {
    const f = fixture();
    const { d, notices, bindings, advance } = deps(f);
    expect(await managerIngress({ openId: 'ou_x', unionId: 'on_x' }, 'oc_x', d)).toEqual({ allowed: false, reason: 'unregistered' });
    await managerIngress({ openId: 'ou_x' }, 'oc_x', d);
    expect(notices).toEqual([UNREGISTERED_TEXT]);
    advance(61 * 60_000);
    await managerIngress({ openId: 'ou_x' }, 'oc_x', d);
    expect(notices).toHaveLength(2);
    expect(bindings.size).toBe(0);
  });

  it('resolves a user added by email on first DM and binds their chat to their folder', async () => {
    const f = fixture();
    f.users.add({ userId: 'alice', name: 'Alice', contact: 'alice@corp.com', roots: [join(f.root, 'w/alice')] });
    const { d, bindings } = deps(f);
    const r = await managerIngress({ openId: 'ou_alice', unionId: 'on_alice' }, 'oc_alice', d);
    expect(r.allowed).toBe(true);
    const alice = f.users.get('alice')!;
    expect(alice).toMatchObject({ openId: 'ou_alice', unionId: 'on_alice', dmChatId: 'oc_alice' });
    expect(bindings.get('oc_alice')).toBe(userFolder(alice));
  });

  it('turns away suspended users', async () => {
    const f = fixture();
    f.users.add({ userId: 'bob', contact: 'on_bob' });
    f.users.update('bob', { status: 'suspended' });
    const { d } = deps(f);
    expect(await managerIngress({ unionId: 'on_bob' }, 'oc_b', d)).toEqual({ allowed: false, reason: 'suspended' });
  });
});

describe('caller scoping', () => {
  it('identifies the user from their ManagerBot chat, refuses coding sessions, and treats the host as admin', () => {
    const f = fixture();
    f.users.add({ userId: 'alice', contact: 'on_a' });
    f.users.bindIdentity('alice', { dmChatId: 'oc_alice' });
    const args = parseManagerArgs([]);
    if ('error' in args) throw new Error(args.error);
    // No manager bot in bots.json here → a ManagerBot chat can't be recognised; host rules apply.
    expect(resolveCaller(args, f.users, {})).toEqual({ admin: true, scoped: false });
    expect(() => resolveCaller(args, f.users, { MIKUBOT_SESSION_ID: 's1', MIKUBOT_RUNTIME_APP_ID: 'local_exec' })).toThrow(/only be used from ManagerBot/);
    const as = parseManagerArgs(['--as', 'alice']);
    if ('error' in as) throw new Error(as.error);
    expect(resolveCaller(as, f.users, {})).toMatchObject({ user: { userId: 'alice' }, scoped: true });
  });
});

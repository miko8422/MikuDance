import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ManagerRegistry } from '../src/manager/registry.js';
import { deliverFiredWatch, dueWatches, watchBriefPrompt, type WatchDeliveryDeps } from '../src/manager/watch.js';
import type { SessionDigest } from '../src/manager/digest.js';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'mgr-watch-')); dirs.push(root);
  const cwd = join(root, 'repo'); mkdirSync(join(cwd, '.git'), { recursive: true });
  return { root, cwd, registry: new ManagerRegistry(join(root, 'data', 'manager', 'registry.sqlite')) };
}
const digest = (over: Partial<SessionDigest>): SessionDigest => ({
  sessionId: 's1', larkAppId: 'cli_exec', runtime: 'working', alive: true, headless: true, ...over,
});

describe('manager watches', () => {
  it('fires only after a new finished turn, on close, or on needs-you — and only once', () => {
    const { cwd, registry } = fixture();
    registry.applyDigest('cli_exec', [digest({ workingDir: cwd, title: 'Login fix', latestReplyText: 'old', latestReplyAt: 1000, runtime: 'idle' })]);
    const w = registry.addWatch({ watchId: 'w1', sessionId: 's1', managerAppId: 'cli_mgr', chatId: 'oc_x', note: 'ping me' });
    expect(w.baselineReplyAt).toBe(1000);
    const due = () => dueWatches(registry.listWatches('active'), id => registry.get(id));
    expect(due()).toHaveLength(0); // idle, but no new turn since watching
    registry.applyDigest('cli_exec', [digest({ workingDir: cwd, latestReplyText: 'mid', latestReplyAt: 2000, runtime: 'working' })]);
    expect(due()).toHaveLength(0); // new reply but still working
    registry.applyDigest('cli_exec', [digest({ workingDir: cwd, latestReplyText: 'done!', latestReplyAt: 3000, runtime: 'idle' })]);
    const fired = due();
    expect(fired.map(f => f.kind)).toEqual(['done']);
    expect(registry.markWatchFired('w1', 'done')).toBe(true);
    expect(registry.markWatchFired('w1', 'done')).toBe(false);
    expect(due()).toHaveLength(0);
    expect(watchBriefPrompt(fired[0]!, 'You are Natsume.')).toContain('You are Natsume.');
    expect(watchBriefPrompt(fired[0]!, '')).toContain('ping me');
    registry.close();
  });

  it('fires on close and on needs-you; re-watching replaces the old watch', () => {
    const { cwd, registry } = fixture();
    registry.applyDigest('cli_exec', [digest({ sessionId: 'a', workingDir: cwd }), digest({ sessionId: 'b', workingDir: cwd })]);
    registry.addWatch({ watchId: 'wa', sessionId: 'a', managerAppId: 'm', chatId: 'oc_x' });
    registry.addWatch({ watchId: 'wa2', sessionId: 'a', managerAppId: 'm', chatId: 'oc_x' });
    registry.addWatch({ watchId: 'wb', sessionId: 'b', managerAppId: 'm', chatId: 'oc_x' });
    expect(registry.listWatches('active').map(w => w.watchId).sort()).toEqual(['wa2', 'wb']);
    registry.applyDigest('cli_exec', [
      digest({ sessionId: 'a', workingDir: cwd, alive: false, runtime: 'closed', closedAt: 5 }),
      digest({ sessionId: 'b', workingDir: cwd, runtime: 'idle', attention: 'which DB?' }),
    ]);
    const kinds = dueWatches(registry.listWatches('active'), id => registry.get(id)).map(f => `${f.watch.sessionId}:${f.kind}`).sort();
    expect(kinds).toEqual(['a:closed', 'b:needs_you']);
    expect(registry.cancelWatch('b')).toBe(1);
    registry.close();
  });

  function deps(over: Partial<WatchDeliveryDeps>) {
    const calls: string[] = [];
    const d: WatchDeliveryDeps = {
      runAgent: async () => JSON.stringify({ markdown: '**登录修复完成**，测试全绿。', emoji: 'done' }),
      cwd: '/tmp', persona: 'Natsume', recipientOpenIds: ['ou_alice'],
      post: async (md) => { calls.push(`post:${md.split('\n')[0]}`); return 'om_1'; },
      react: async (id, e) => { calls.push(`react:${id}:${e}`); },
      urgent: async (id, ids) => { calls.push(`urgent:${id}:${ids.join(',')}`); },
      log: () => {},
      ...over,
    };
    return { d, calls };
  }

  it('posts an in-character brief outside the conversation and buzzes the watcher', async () => {
    const { cwd, registry } = fixture();
    registry.applyDigest('cli_exec', [digest({ workingDir: cwd, title: 'Login fix', runtime: 'idle' })]);
    registry.addWatch({ watchId: 'w1', sessionId: 's1', managerAppId: 'cli_mgr', chatId: 'oc_alice', userId: 'alice' });
    const { d, calls } = deps({});
    const f = { watch: registry.listWatches('active')[0]!, kind: 'done' as const, session: registry.get('s1') };
    expect(f.watch.userId).toBe('alice');
    expect(await deliverFiredWatch(registry, f, d)).toBe('brief om_1, buzzed');
    expect(calls).toEqual(['post:**登录修复完成**，测试全绿。', 'react:om_1:DONE', 'urgent:om_1:ou_alice']);
    registry.close();
  });

  it('falls back to a plain notice when the brief job fails', async () => {
    const { cwd, registry } = fixture();
    registry.applyDigest('cli_exec', [digest({ workingDir: cwd, title: 'Login fix', runtime: 'idle' })]);
    registry.addWatch({ watchId: 'w1', sessionId: 's1', managerAppId: 'cli_mgr', chatId: 'oc_x' });
    const { d, calls } = deps({ runAgent: async () => { throw new Error('boom'); } });
    const f = { watch: registry.listWatches('active')[0]!, kind: 'done' as const, session: registry.get('s1') };
    const outcome = await deliverFiredWatch(registry, f, d);
    expect(outcome).toBe('fallback om_1 (boom), buzzed');
    expect(calls).toEqual(['post:🔔 Login fix 已完成', 'urgent:om_1:ou_alice']);
    registry.close();
  });
});

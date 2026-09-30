import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ManagerRegistry } from '../src/manager/registry.js';
import { deliverFiredWatch, dueWatches, findSentMessage, watchBriefInstruction, type WatchDeliveryDeps } from '../src/manager/watch.js';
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
    expect(watchBriefInstruction(fired[0]!)).toContain('[watcher]');
    expect(watchBriefInstruction(fired[0]!)).toContain('ping me');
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

  it('finds the brief the manager sent, preferring the trigger turn', () => {
    const { root } = fixture();
    const dir = join(root, 'turn-sends'); mkdirSync(dir);
    writeFileSync(join(dir, 'm1.jsonl'), [
      JSON.stringify({ sentAtMs: 10, messageId: 'om_old' }),
      JSON.stringify({ sentAtMs: 200, messageId: 'om_other', turnId: 'u1' }),
      JSON.stringify({ sentAtMs: 210, messageId: 'om_brief', turnId: 'trg_1' }),
    ].join('\n'));
    expect(findSentMessage(root, 'm1', 100, 'trg_1')).toBe('om_brief');
    expect(findSentMessage(root, 'm1', 100)).toBe('om_other');
    expect(findSentMessage(root, 'm1', 1000)).toBeUndefined();
  });

  function deps(root: string, over: Partial<WatchDeliveryDeps>) {
    const calls: string[] = [];
    let clock = 100;
    const d: WatchDeliveryDeps = {
      dataDir: root, managerAppId: 'cli_mgr', ownerOpenId: 'ou_me',
      trigger: async () => ({ ok: true, sessionId: 'm1', triggerId: 'trg_1' }),
      sendOwnerText: async (_o, text) => { calls.push(`text:${text.split('\n')[0]}`); return 'om_fallback'; },
      urgent: async (id, ids) => { calls.push(`urgent:${id}:${ids.join(',')}`); },
      sleep: async ms => { clock += ms; },
      now: () => clock,
      log: () => {},
      ...over,
    };
    return { d, calls };
  }

  it('buzzes the manager brief when it arrives', async () => {
    const { root, cwd, registry } = fixture();
    registry.applyDigest('cli_exec', [digest({ workingDir: cwd, title: 'Login fix', runtime: 'idle', latestReplyAt: 9, latestReplyText: 'all green' })]);
    registry.addWatch({ watchId: 'w1', sessionId: 's1', managerAppId: 'cli_mgr', chatId: 'oc_x', now: 1 });
    mkdirSync(join(root, 'turn-sends'));
    writeFileSync(join(root, 'turn-sends', 'm1.jsonl'), `${JSON.stringify({ sentAtMs: 150, messageId: 'om_brief', turnId: 'trg_1' })}\n`);
    const { d, calls } = deps(root, {});
    const f = { watch: registry.listWatches('active')[0]!, kind: 'done' as const, session: registry.get('s1') };
    expect(await deliverFiredWatch(registry, f, d)).toBe('brief om_brief, buzzed');
    expect(calls).toEqual(['urgent:om_brief:ou_me']);
    expect(registry.listWatches().find(w => w.watchId === 'w1')?.delivery).toBe('brief om_brief, buzzed');
    registry.close();
  });

  it('falls back to a direct notice when the manager cannot be woken', async () => {
    const { root, cwd, registry } = fixture();
    registry.applyDigest('cli_exec', [digest({ workingDir: cwd, title: 'Login fix', runtime: 'idle' })]);
    registry.addWatch({ watchId: 'w1', sessionId: 's1', managerAppId: 'cli_mgr', chatId: 'oc_x' });
    const { d, calls } = deps(root, { trigger: async () => ({ ok: false, error: 'boom' }) });
    const f = { watch: registry.listWatches('active')[0]!, kind: 'done' as const, session: registry.get('s1') };
    const outcome = await deliverFiredWatch(registry, f, d);
    expect(outcome).toContain('fallback om_fallback (boom), buzzed');
    expect(calls).toEqual(['text:🔔 Login fix 已完成', 'urgent:om_fallback:ou_me']);
    registry.close();
  });
});

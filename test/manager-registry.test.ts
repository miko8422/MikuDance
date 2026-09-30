import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ManagerRegistry } from '../src/manager/registry.js';
import type { SessionDigest } from '../src/manager/digest.js';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'mgr-registry-')); dirs.push(root);
  const repo = join(root, 'shop-api');
  mkdirSync(join(repo, '.git'), { recursive: true });
  mkdirSync(join(repo, 'packages', 'web'), { recursive: true });
  const loose = join(root, 'scratch');
  mkdirSync(loose);
  return { root, repo, loose, registry: new ManagerRegistry(join(root, 'data', 'manager', 'registry.sqlite')) };
}

const digest = (over: Partial<SessionDigest>): SessionDigest => ({
  sessionId: 's1', larkAppId: 'cli_exec', runtime: 'working', alive: true, headless: true, ...over,
});

describe('manager registry', () => {
  it('groups folders into projects by git root, explicit mapping and alias', () => {
    const { repo, loose, registry } = fixture();
    expect(registry.resolveProject(join(repo, 'packages', 'web')).project).toBe('shop-api');
    expect(registry.resolveProject(loose).project).toBe('scratch');
    registry.setProject(loose, '实验');
    registry.addAlias('实验', 'lab');
    expect(registry.resolveProject(join(loose)).project).toBe('实验');
    expect(registry.canonicalProject('LAB')).toBe('实验');
    registry.close();
  });

  it('records a launch and lets later digests fill runtime state without losing the task', () => {
    const { repo, registry } = fixture();
    registry.recordLaunch({ sessionId: 's1', larkAppId: 'cli_exec', cwd: repo, title: 'Login fix', task: 'Fix the login timeout', launchedBy: 'manager:m1', now: 1000 });
    registry.applyDigest('cli_exec', [digest({ workingDir: repo, firstUserText: 'Fix the login timeout', latestUserText: 'also add a test', latestUserAt: 5000, todos: { done: 1, total: 3 } })], 6000);
    const s = registry.get('s1')!;
    expect(s.originalTask).toBe('Fix the login timeout');
    expect(s.latestRequest).toBe('also add a test');
    expect(s.project).toBe('shop-api');
    expect(s.todos).toEqual({ done: 1, total: 3 });
    expect(registry.list({ project: 'shop-api', alive: true }).map(r => r.sessionId)).toEqual(['s1']);
    registry.close();
  });

  it('keeps the last request after close clears previews, and never regresses to an older one', () => {
    const { repo, registry } = fixture();
    registry.applyDigest('cli_exec', [digest({ workingDir: repo, latestUserText: 'new', latestUserAt: 9000 })], 9000);
    registry.applyDigest('cli_exec', [digest({ workingDir: repo, latestUserText: 'old', latestUserAt: 1000 })], 9500);
    expect(registry.get('s1')!.latestRequest).toBe('new');
    registry.applyDigest('cli_exec', [digest({ workingDir: repo, alive: false, runtime: 'closed', closedAt: 10_000 })], 10_000);
    const s = registry.get('s1')!;
    expect(s.alive).toBe(false);
    expect(s.latestRequest).toBe('new');
    registry.close();
  });

  it('flags sessions deleted from botmux but keeps their record', () => {
    const { repo, registry } = fixture();
    registry.applyDigest('cli_exec', [digest({ sessionId: 'a', workingDir: repo }), digest({ sessionId: 'b', workingDir: repo })]);
    registry.applyDigest('cli_other', [digest({ sessionId: 'x', larkAppId: 'cli_other', workingDir: repo })]);
    const { missing } = registry.applyDigest('cli_exec', [digest({ sessionId: 'a', workingDir: repo })]);
    expect(missing).toBe(1);
    expect(registry.get('b')!.missing).toBe(true);
    expect(registry.get('x')!.missing).toBe(false);
    expect(registry.list().map(r => r.sessionId).sort()).toEqual(['a', 'x']);
    registry.close();
  });

  it('finds sessions by id prefix or unique task words, preferring alive ones', () => {
    const { repo, registry } = fixture();
    registry.recordLaunch({ sessionId: 'aaaa1111-0000', larkAppId: 'cli_exec', cwd: repo, task: 'Migrate payments to Stripe', launchedBy: 'cli' });
    registry.recordLaunch({ sessionId: 'bbbb2222-0000', larkAppId: 'cli_exec', cwd: repo, task: 'Old payments cleanup', launchedBy: 'cli' });
    registry.markClosed('bbbb2222-0000');
    expect(registry.find('aaaa11').match?.sessionId).toBe('aaaa1111-0000');
    expect(registry.find('stripe').match?.sessionId).toBe('aaaa1111-0000');
    expect(registry.find('payments').match?.sessionId).toBe('aaaa1111-0000');
    expect(registry.find('nothing-like-this').match).toBeUndefined();
    registry.close();
  });
});

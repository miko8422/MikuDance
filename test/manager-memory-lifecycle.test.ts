import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore, MAX_MEMORIES_PER_USER, renderMemory } from '../src/manager/memory.js';
import {
  DEFAULT_RETENTION, EpochStore, codePoints, decide, dueAt, initialScore, readConversation, scoreAt, turnStats, validateRetention,
  type ConvMessage,
} from '../src/manager/lifecycle.js';
import { curatorPrompt, renderHandoff } from '../src/manager/curator.js';
import { UserStore } from '../src/manager/users.js';
import { lifecycleTick, __resetRotationState, type RotationDeps } from '../src/manager/rotation.js';

const dirs: string[] = [];
beforeEach(() => { __resetRotationState(); });
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function tmp() { const d = mkdtempSync(join(tmpdir(), 'mgr-mem-')); dirs.push(d); return d; }

describe('memory bank', () => {
  it('is strictly per user: no cross-user update/delete, dedupe, cap', () => {
    const m = new MemoryStore(join(tmp(), 'db.sqlite'));
    const a = m.add('alice', 'preferences', 'Likes short answers', 'user');
    expect(m.add('alice', 'preferences', 'likes short answers', 'user').memId).toBe(a.memId);
    expect(m.update('bob', a.memId, 'hijacked')).toBe(false);
    expect(m.delete('bob', a.memId)).toBe(false);
    const applied = m.apply('bob', [{ op: 'delete', id: a.memId }, { op: 'add', topic: 'about', text: 'Bob is on the infra team' }], 'curator:s1');
    expect(applied).toMatchObject({ added: 1, deleted: 0, skipped: 1 });
    expect(m.list('alice').map(e => e.text)).toEqual(['Likes short answers']);
    expect(m.list('bob').map(e => e.text)).toEqual(['Bob is on the infra team']);
    expect(m.forget('alice', 'short')).toBe(1);
    for (let i = 0; i < MAX_MEMORIES_PER_USER; i++) m.add('carol', 'about', `fact ${i}`, 'user');
    expect(() => m.add('carol', 'about', 'one too many', 'user')).toThrow(/full/);
    expect(renderMemory(m.list('bob'))).toContain('### About the user');
  });
});

describe('retention formula', () => {
  const c = DEFAULT_RETENTION;
  it('matches the specified log curve and window', () => {
    const s0 = initialScore(100, 30, c);
    expect(s0).toBeCloseTo(0.15 * Math.log1p(100) + 0.10 * Math.log1p(30), 10);
    expect(initialScore(0, 0, c)).toBe(c.SMin);
    expect(initialScore(1e12, 1e12, c)).toBe(c.SMax);
    const due = dueAt(0, s0, c);
    expect(due).toBe(7200_000 + Math.ceil(900 * Math.expm1(s0) * 1000));
    expect(scoreAt(7_199_000, 0, s0, c)).toBe(s0);
    expect(scoreAt(due, 0, s0, c)).toBeCloseTo(0, 6);
    expect(() => validateRetention({ ...c, K: 0 })).toThrow();
    expect(() => validateRetention({ ...c, TSeconds: Number.NaN })).toThrow();
    expect(codePoints('中文😀a')).toBe(4);
  });
});

describe('turn stats and decisions', () => {
  const msg = (role: 'user' | 'assistant', at: number, text = 'x'): ConvMessage => ({ role, at, text });
  it('groups the latest request and its last reply', () => {
    const s = turnStats([msg('user', 1), msg('assistant', 2), msg('user', 10, 'ab'), msg('user', 12, '中文'), msg('assistant', 15), msg('assistant', 20)]);
    expect(s).toMatchObject({ answered: true, lastUserAt: 12, lastReplyAt: 20, requestLength: 4, executionSeconds: 0.01 });
    expect(turnStats([msg('user', 1), msg('assistant', 2), msg('user', 5)]).answered).toBe(false);
  });

  it('records completions, invalidates on new messages, rotates only when due and idle', () => {
    const e = new EpochStore(join(tmp(), 'db.sqlite'));
    let epoch = e.ensure({ sessionId: 's', userId: 'u', chatId: 'c', startedAt: 0, config: DEFAULT_RETENTION });
    const answered = turnStats([msg('user', 1000), msg('assistant', 5000)]);
    expect(decide(epoch, { alive: true, busy: false, stats: answered }, 6000).kind).toBe('record');
    epoch = e.recordCompletion('s', { lastUserAt: 1000, lastReplyAt: 5000, requestLength: 1, executionSeconds: 4 }, DEFAULT_RETENTION);
    expect(decide(epoch, { alive: true, busy: false, stats: answered }, epoch.dueAt - 1).kind).toBe('none');
    expect(decide(epoch, { alive: true, busy: true, stats: answered }, epoch.dueAt).kind).toBe('none');
    expect(decide(epoch, { alive: true, busy: false, stats: answered }, epoch.dueAt).kind).toBe('rotate');
    const pending = turnStats([msg('user', 1000), msg('assistant', 5000), msg('user', 9000)]);
    expect(decide(epoch, { alive: true, busy: false, stats: pending }, epoch.dueAt)).toEqual({ kind: 'bump', lastUserAt: 9000 });
    expect(e.beginRotation('s', epoch.generation)).toBe(true);
    e.bump('s', 9000);
    expect(e.get('s')!.state).toBe('active');
    expect(e.beginRotation('s', epoch.generation)).toBe(false);
    expect(decide(e.get('s')!, { alive: false, busy: false, stats: answered }, 0).kind).toBe('curate_closed');
  });
});

describe('curator prompt and handoff', () => {
  it('states the keep/skip policy and carries the last messages verbatim', () => {
    const p = curatorPrompt({ userName: 'Alice', memories: [], conversation: [{ role: 'user', text: 'call me Ali', at: 1 }] });
    expect(p).toContain('ONE user: Alice');
    expect(p).toContain('launching, listing, closing or watching coding sessions');
    expect(p).toContain('daily brief / news');
    const h = renderHandoff({ summary: 'Compared repos', focus: 'pick one', open_items: ['A or B?'], commitments: [] },
      [{ role: 'user', text: 'which is better?', at: 1 }, { role: 'assistant', text: 'A or B?', at: 2 }], 2);
    expect(h).toContain('**Still open:**\n- A or B?');
    expect(h).toContain('> **User:** which is better?');
  });
});

describe('rotation (per user)', () => {
  function setup() {
    const root = tmp();
    process.env.MIKUBOT_MANAGER_HOME = join(root, 'manager');
    const db = join(root, 'db.sqlite');
    const users = new UserStore(db); const memory = new MemoryStore(db); const epochs = new EpochStore(db);
    users.add({ userId: 'alice', name: 'Alice', contact: 'on_a' });
    users.bindIdentity('alice', { dmChatId: 'oc_a' });
    mkdirSync(join(root, 'queues')); mkdirSync(join(root, 'turn-sends'));
    writeFileSync(join(root, 'queues', 'oc_a.jsonl'), `${JSON.stringify({ senderType: 'user', content: 'I prefer Chinese replies', createTime: '1000' })}\n`);
    writeFileSync(join(root, 'turn-sends', 's1.jsonl'), [
      JSON.stringify({ sentAtMs: 2000, previewText: '好的，以后用中文回复。', turnId: 't1' }),
      JSON.stringify({ sentAtMs: 2500, previewText: 'daily brief content', turnId: 'schedule:abc' }),
    ].join('\n') + '\n');
    const calls: string[] = [];
    let now = 3000;
    let busy = false;
    const deps: RotationDeps = {
      dataDir: root, users, memory, epochs,
      runAgent: async (job) => {
        calls.push(`agent:${job.prompt.includes('daily brief content') ? 'LEAK' : 'clean'}`);
        return JSON.stringify({ memory_ops: [{ op: 'add', id: '', topic: 'preferences', text: 'Prefers replies in Chinese' }], handoff: { summary: 'Set language', focus: '', open_items: [], commitments: [] } });
      },
      writeFolder: () => { calls.push('write'); },
      closeSession: async (id) => { calls.push(`close:${id}`); return true; },
      isBusy: () => busy,
      now: () => now, log: () => {},
    };
    return { root, users, memory, epochs, deps, calls, setNow: (n: number) => { now = n; }, setBusy: (b: boolean) => { busy = b; } };
  }

  it('keeps the session through the window, then curates memory + handoff and closes it', async () => {
    const t = setup();
    const live = [{ sessionId: 's1', chatId: 'oc_a', createdAt: 0, busy: false }];
    await Promise.all(lifecycleTick(live, t.deps));
    const due = t.epochs.get('s1')!.dueAt;
    expect(due).toBeGreaterThan(2000 + 7200_000);
    t.setNow(due - 1);
    expect(lifecycleTick(live, t.deps)).toHaveLength(0);
    t.setNow(due);
    await Promise.all(lifecycleTick(live, t.deps));
    expect(t.calls).toEqual(['agent:clean', 'write', 'close:s1']);
    expect(t.memory.list('alice').map(m => m.text)).toEqual(['Prefers replies in Chinese']);
    expect(t.epochs.handoff('alice')?.content).toContain('Set language');
    expect(t.epochs.get('s1')!.state).toBe('closed');
  });

  it('cancels the close when the user writes during curation', async () => {
    const t = setup();
    const live = [{ sessionId: 's1', chatId: 'oc_a', createdAt: 0, busy: false }];
    await Promise.all(lifecycleTick(live, t.deps));
    t.setNow(t.epochs.get('s1')!.dueAt);
    const inner = t.deps.runAgent;
    t.deps.runAgent = async (job) => {
      appendFileSync(join(t.root, 'queues', 'oc_a.jsonl'), `${JSON.stringify({ senderType: 'user', content: 'wait, one more thing', createTime: String(t.epochs.get('s1')!.dueAt) })}\n`);
      return inner(job);
    };
    await Promise.all(lifecycleTick(live, t.deps));
    expect(t.calls.some(c => c.startsWith('close:'))).toBe(false);
    expect(t.epochs.get('s1')!.state).toBe('active');
    expect(t.epochs.handoff('alice')).toBeUndefined();
  });

  it('curates (without closing) a session that was closed elsewhere', async () => {
    const t = setup();
    await Promise.all(lifecycleTick([{ sessionId: 's1', chatId: 'oc_a', createdAt: 0, busy: false }], t.deps));
    await Promise.all(lifecycleTick([], t.deps));
    expect(t.calls).toEqual(['agent:clean', 'write']);
    expect(t.epochs.get('s1')!.closeReason).toBe('closed-elsewhere');
  });

  it('records a failure and backs off instead of retrying every tick', async () => {
    const t = setup();
    t.deps.runAgent = async () => { throw new Error('model down'); };
    await Promise.all(lifecycleTick([{ sessionId: 's1', chatId: 'oc_a', createdAt: 0, busy: false }], t.deps));
    await Promise.all(lifecycleTick([], t.deps));
    expect(t.epochs.get('s1')!.state).toBe('failed');
    expect(lifecycleTick([], t.deps)).toHaveLength(0);
  });
});

describe('conversation source', () => {
  it('excludes routine turns, slash commands and other senders', () => {
    const root = tmp();
    mkdirSync(join(root, 'queues')); mkdirSync(join(root, 'turn-sends'));
    writeFileSync(join(root, 'queues', 'oc.jsonl'), [
      { senderType: 'user', content: 'hello', createTime: '10' },
      { senderType: 'user', content: '/close', createTime: '11' },
      { senderType: 'app', content: 'bot text', createTime: '12' },
      { senderType: 'user', content: 'old', createTime: '1' },
    ].map(r => JSON.stringify(r)).join('\n'));
    writeFileSync(join(root, 'turn-sends', 's.jsonl'), [
      { sentAtMs: 20, previewText: 'hi there', turnId: 'u1' },
      { sentAtMs: 21, previewText: 'digest', turnId: 'schedule:x' },
    ].map(r => JSON.stringify(r)).join('\n'));
    expect(readConversation(root, 'oc', 's', 5).map(m => `${m.role}:${m.text}`)).toEqual(['user:hello', 'assistant:hi there']);
  });
});

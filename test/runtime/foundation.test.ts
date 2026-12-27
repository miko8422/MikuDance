import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ContextBuilder,
  JsonInputAdapter,
  ManagerRuntime,
  ProviderRegistry,
  IsolationManager,
  RexBackend,
  RuntimeApi,
  RexCliClient,
  SessionSupervisor,
  SqliteRuntimeStore,
  type ExecutionHandle,
  type ExecutionBackend,
  type SessionSpec,
  type SessionState,
} from '../../src/runtime/index.js';

class FakeRexClient {
  readonly output = new Map<string, string>();
  readonly sent: Array<{ terminalId: string; text: string }> = [];
  readonly created: string[] = [];
  async create(spec: SessionSpec): Promise<{ terminalId: string }> {
    const terminalId = `term-${spec.id}`;
    this.created.push(`${spec.id}:${spec.provider.provider}:${spec.provider.model}`);
    this.output.set(terminalId, 'ready');
    return { terminalId };
  }
  async capture(terminalId: string): Promise<string> { return this.output.get(terminalId) ?? ''; }
  async send(terminalId: string, text: string): Promise<void> { this.sent.push({ terminalId, text }); }
  async wait(): Promise<SessionState> { return 'idle'; }
  async close(terminalId: string): Promise<void> { this.output.delete(terminalId); }
}

const tempDirs: string[] = [];
function makeStore(): SqliteRuntimeStore {
  const dir = mkdtempSync(join(tmpdir(), 'miku-runtime-test-'));
  tempDirs.push(dir);
  return new SqliteRuntimeStore(join(dir, 'runtime.sqlite'));
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('foundation runtime contracts', () => {
  it('creates, observes, controls, closes and archives a Rex-backed worker', async () => {
    const store = makeStore();
    const rex = new FakeRexClient();
    const supervisor = new SessionSupervisor(store, new RexBackend(rex));
    const spec: SessionSpec = {
      id: 'worker-1', kind: 'worker', title: 'Refactor', cwd: process.cwd(), backend: 'rex',
      provider: { provider: 'codex', model: 'default', toolsProfile: 'worker', mcpProfile: 'worker', skillsProfile: 'worker', contextBudget: 8_000 },
    };
    await supervisor.create(spec);
    expect(supervisor.get('worker-1').state).toBe('idle');
    expect(await supervisor.observe('worker-1')).toBe('ready');
    supervisor.queueControl({ sessionId: 'worker-1', mode: 'queue', payload: 'continue', requestedBy: 'manager', idempotencyKey: 'c1' });
    await supervisor.drainControls('worker-1');
    expect(rex.sent).toEqual([{ terminalId: 'term-worker-1', text: 'continue' }]);
    await supervisor.setState('worker-1', 'completed');
    await supervisor.close('worker-1');
    const archive = supervisor.archive('worker-1', { summary: 'done', evidenceRefs: ['evt'], artifactRefs: [], status: 'completed' });
    expect(archive.status).toBe('completed');
    expect(store.getArchive('worker-1')?.summary).toBe('done');
    store.close();
  });

  it('keeps queued control idempotent and does not require a live turn', () => {
    const store = makeStore();
    const supervisor = new SessionSupervisor(store, new RexBackend(new FakeRexClient()));
    const first = supervisor.queueControl({ sessionId: 's', mode: 'queue', payload: 'x', requestedBy: 'manager', idempotencyKey: 'same' });
    const second = supervisor.queueControl({ sessionId: 's', mode: 'queue', payload: 'x', requestedBy: 'manager', idempotencyKey: 'same' });
    expect(second.id).toBe(first.id);
    expect(supervisor.controls.peek('s')).toHaveLength(1);
    store.close();
  });

  it('packs a bounded context and reports omitted low-priority sections', () => {
    const packet = new ContextBuilder().build({
      protocol: 'protocol', objective: 'objective', activeWorkers: ['worker'], pendingControls: [],
      recentMessages: ['recent '.repeat(300)], eventDeltas: ['event '.repeat(300)], memory: ['memory '.repeat(300)],
    }, 256);
    expect(packet.estimatedTokens).toBeLessThanOrEqual(256);
    expect(packet.omittedSections.length).toBeGreaterThan(0);
  });

  it('wakes ManagerBot from user input and forbids scheduled worker spawning', async () => {
    const store = makeStore();
    const supervisor = new SessionSupervisor(store, new RexBackend(new FakeRexClient()));
    const wakes: string[] = [];
    const manager = new ManagerRuntime(store, supervisor, {
      defaultCwd: process.cwd(),
      isolationRoot: mkdtempSync(join(tmpdir(), 'miku-isolation-')),
      onWake: async request => { wakes.push(request.reason); },
    });
    const session = await manager.createManager();
    manager.submitInput({ source: 'lark', conversationId: 'chat', actorId: 'user', text: 'hello' }, session.id);
    manager.submitInput({ source: 'lark', conversationId: 'chat', actorId: 'user', text: 'second' }, session.id);
    await manager.scheduler.tick();
    expect(wakes).toEqual(['user_input']);
    expect(manager.canSpawnWorker('scheduled_job')).toBe(false);
    expect(manager.canSpawnWorker('manager_plan')).toBe(true);
    await expect(manager.spawnWorker(session.id, {
      cwd: process.cwd(), backend: 'rex', provider: session.provider,
    }, 'scheduled_job')).rejects.toThrow('scheduled jobs cannot spawn');
    store.close();
  });

  it('switches the ManagerBot provider profile through an epoch boundary', async () => {
    const store = makeStore();
    const rex = new FakeRexClient();
    const manager = new ManagerRuntime(store, new SessionSupervisor(store, new RexBackend(rex)), { defaultCwd: process.cwd(), isolationRoot: mkdtempSync(join(tmpdir(), 'miku-isolation-')) });
    const session = await manager.createManager();
    const switched = await manager.switchProfile(session.id, {
      provider: 'claude', model: 'sonnet', toolsProfile: 'manager', mcpProfile: 'manager', skillsProfile: 'manager', contextBudget: 12_000,
    });
    expect(switched.provider.provider).toBe('claude');
    expect(switched.state).toBe('idle');
    expect((manager.supervisor as SessionSupervisor).list('manager')).toHaveLength(1);
    expect(rex.created).toHaveLength(2);
    expect(rex.created[0]).toMatch(/:codex:default$/);
    expect(rex.created[1]).toMatch(/:claude:sonnet$/);
    expect(store.getHandoff(session.id)?.objective).toContain('claude/sonnet');
    store.close();
  });

  it('exposes Codex, Claude Code, agy and source-neutral input adapters', () => {
    const registry = new ProviderRegistry();
    expect(registry.list().map(provider => provider.id)).toEqual(['codex', 'claude', 'agy']);
    expect(new JsonInputAdapter('fish_audio').normalize({ conversationId: 'c', actorId: 'u', intent: { goal: 'x' } })).toMatchObject({ source: 'fish_audio', structuredIntent: { goal: 'x' } });
  });

  it('isolates ManagerBot capabilities and provider state from workers', () => {
    const isolation = new IsolationManager(mkdtempSync(join(tmpdir(), 'miku-isolation-test-')));
    const manager = isolation.create('manager', 'manager-1');
    const worker = isolation.create('worker', 'worker-1');
    expect(manager.codexHome).not.toBe(worker.codexHome);
    expect(manager.memoryNamespace).not.toBe(worker.memoryNamespace);
    expect(manager.capabilities).toContain('runtime:control');
    expect(worker.capabilities).not.toContain('runtime:control');
    expect(() => isolation.assert(worker, 'runtime:control')).toThrow('capability denied');
  });

  it('maps provider sessions to Rex CLI create/capture/send/wait/close operations', async () => {
    const commands: string[][] = [];
    const client = new RexCliClient({
      providerRegistry: new ProviderRegistry(),
      runCommand: async (_bin, args) => {
        commands.push(args);
        if (args[0] === 'new') return JSON.stringify({ block_ids: ['block-1'] });
        return args[0] === 'capture' ? 'screen' : '';
      },
    });
    const spec: SessionSpec = {
      id: 'rex-1', kind: 'worker', cwd: process.cwd(), backend: 'rex',
      provider: { provider: 'codex', model: 'gpt', toolsProfile: 'worker', mcpProfile: 'worker', skillsProfile: 'worker', contextBudget: 8_000 },
    };
    expect(await client.create(spec)).toEqual({ terminalId: 'block-1' });
    expect(await client.capture('block-1')).toBe('screen');
    await client.send('block-1', 'hello');
    await client.wait('block-1', 1_000);
    await client.close('block-1');
    expect(commands[0]).toEqual(['new', '--json', '--cwd', process.cwd(), '--', 'codex', '--model', 'gpt']);
    expect(commands[1]).toEqual(['capture', '-b', 'block-1', '--trim']);
    expect(commands[2]).toEqual(['send', '--submit', '-b', 'block-1', 'hello']);
    expect(commands[3]).toEqual(['wait', '--for', '1s', 'block-1']);
    expect(commands[4]?.[0]).toBe('api');
  });

  it('exposes terminal grants for ManagerBot and users', async () => {
    const store = makeStore();
    const supervisor = new SessionSupervisor(store, new RexBackend(new FakeRexClient()));
    await supervisor.create({
      id: 'api-worker', kind: 'worker', cwd: process.cwd(), backend: 'rex',
      provider: { provider: 'codex', model: 'default', toolsProfile: 'worker', mcpProfile: 'worker', skillsProfile: 'worker', contextBudget: 8_000 },
    });
    const api = new RuntimeApi(store, supervisor, { token: 'test-token' });
    const grant = api.terminal.grant('api-worker', 'user-1', ['read', 'write']);
    expect((await api.terminal.capture(grant.id))).toBe('ready');
    api.terminal.send(grant.id, 'queued');
    expect(supervisor.controls.peek('api-worker')).toHaveLength(1);
    api.terminal.revoke(grant.id);
    await expect(api.terminal.capture(grant.id)).rejects.toThrow('grant');
    await api.close().catch(() => {});
    store.close();
  });
});


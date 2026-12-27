import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http';
import { URL } from 'node:url';
import type { ManagerRuntime } from './manager-runtime.js';
import type { RuntimeStore } from './event-store.js';
import type { SessionSupervisor } from './session-supervisor.js';
import { TerminalGateway } from './terminal-gateway.js';

export interface RuntimeApiOptions {
  token?: string;
  manager?: ManagerRuntime;
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.statusCode = status;
  response.setHeader('content-type', 'application/json; charset=utf-8');
  response.end(JSON.stringify(body));
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  if (!chunks.length) return {};
  const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('request body must be a JSON object');
  return value as Record<string, unknown>;
}

export class RuntimeApi {
  readonly terminal: TerminalGateway;
  readonly server: Server;

  constructor(
    private readonly store: RuntimeStore,
    private readonly supervisor: SessionSupervisor,
    private readonly options: RuntimeApiOptions = {},
  ) {
    this.terminal = new TerminalGateway(store, supervisor);
    this.server = createServer((request, response) => void this.handle(request, response));
  }

  listen(port: number, host = '127.0.0.1'): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(port, host, () => resolve());
    });
  }

  close(): Promise<void> {
    return new Promise((resolve, reject) => this.server.close(error => error ? reject(error) : resolve()));
  }

  private authorized(request: IncomingMessage): boolean {
    return !this.options.token || request.headers.authorization === `Bearer ${this.options.token}`;
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      const url = new URL(request.url ?? '/', 'http://runtime.local');
      const parts = url.pathname.split('/').filter(Boolean);
      if (parts[0] !== 'api' || parts[1] !== 'runtime') return json(response, 404, { error: 'not found' });
      if (request.method !== 'GET' && !this.authorized(request)) return json(response, 401, { error: 'unauthorized' });

      if (parts.length === 3 && parts[2] === 'health') return json(response, 200, { ok: true, service: 'miku-runtime' });
      if (parts.length === 3 && parts[2] === 'sessions' && request.method === 'GET') return json(response, 200, { sessions: this.supervisor.list() });
      if (parts.length === 3 && parts[2] === 'archives' && request.method === 'GET') return json(response, 200, { archives: this.store.listArchives(Number(url.searchParams.get('limit') ?? 100)) });

      if (parts[2] === 'manager' && parts[3] === 'input' && request.method === 'POST') {
        if (!this.options.manager) return json(response, 503, { error: 'ManagerBot application is not configured' });
        const body = await readJson(request);
        const existing = this.supervisor.list('manager')[0];
        const manager = existing ?? await this.options.manager.createManager();
        const wake = this.options.manager.submitInput({
          source: String(body.source ?? 'http'),
          conversationId: String(body.conversationId ?? body.chatId ?? manager.id),
          actorId: String(body.actorId ?? body.userId ?? 'unknown'),
          text: typeof body.text === 'string' ? body.text : undefined,
          structuredIntent: body.structuredIntent ?? body.intent,
          replyTarget: body.replyTarget && typeof body.replyTarget === 'object' ? body.replyTarget as Record<string, unknown> : undefined,
        }, manager.id);
        return json(response, 202, { managerSessionId: manager.id, wake });
      }
      if (parts[2] === 'manager' && parts[3] === 'profile' && request.method === 'POST') {
        if (!this.options.manager) return json(response, 503, { error: 'ManagerBot application is not configured' });
        const body = await readJson(request);
        const manager = this.supervisor.list('manager')[0] ?? await this.options.manager.createManager();
        const profile = {
          provider: String(body.provider ?? 'codex'),
          model: String(body.model ?? 'default'),
          reasoningMode: typeof body.reasoningMode === 'string' ? body.reasoningMode : undefined,
          toolsProfile: String(body.toolsProfile ?? 'manager'),
          mcpProfile: String(body.mcpProfile ?? 'manager'),
          skillsProfile: String(body.skillsProfile ?? 'manager'),
          contextBudget: Number(body.contextBudget ?? manager.provider.contextBudget),
        } as const;
        return json(response, 200, { session: await this.options.manager.switchProfile(manager.id, profile) });
      }
      if (parts[2] === 'manager' && parts[3] === 'worker' && request.method === 'POST') {
        if (!this.options.manager) return json(response, 503, { error: 'ManagerBot application is not configured' });
        const body = await readJson(request);
        const manager = this.supervisor.list('manager')[0] ?? await this.options.manager.createManager();
        const session = await this.options.manager.spawnWorker(manager.id, {
          cwd: String(body.cwd ?? process.cwd()),
          title: typeof body.title === 'string' ? body.title : undefined,
          taskId: typeof body.task === 'string' ? body.task : undefined,
          provider: body.provider && typeof body.provider === 'object' ? body.provider as any : manager.provider,
          backend: 'rex',
          metadata: { task: String(body.task ?? '') },
        }, body.origin === 'manager_plan' ? 'manager_plan' : 'user_request');
        if (body.task) this.supervisor.queueControl({
          sessionId: session.id,
          mode: 'queue',
          payload: String(body.task),
          requestedBy: 'manager-api',
          idempotencyKey: `launch:${session.id}`,
        });
        return json(response, 202, { session });
      }

      if (parts[2] !== 'sessions') return json(response, 404, { error: 'not found' });
      const sessionId = parts[3];
      if (!sessionId) return json(response, 404, { error: 'not found' });
      const session = this.supervisor.get(sessionId);
      if (parts[4] === 'events' && request.method === 'GET') {
        return json(response, 200, { events: this.store.listEvents(session.id, Number(url.searchParams.get('after') ?? 0)) });
      }
      if (parts[4] === 'archive' && request.method === 'GET') return json(response, 200, { archive: this.store.getArchive(session.id) ?? null });
      if (parts[4] === 'terminal-grant' && request.method === 'POST') {
        const body = await readJson(request);
        const scopes: Array<'read' | 'write'> = Array.isArray(body.scopes)
          ? body.scopes.map(String).filter(scope => scope === 'read' || scope === 'write') as Array<'read' | 'write'>
          : ['read'];
        return json(response, 201, { grant: this.terminal.grant(session.id, String(body.principal ?? 'runtime-api'), scopes) });
      }
      if (parts[4] === 'observe' && request.method === 'POST') return json(response, 200, { output: await this.supervisor.observe(session.id, 'runtime-api') });
      if (parts[4] === 'controls' && request.method === 'POST') {
        const body = await readJson(request);
        const control = this.supervisor.queueControl({
          sessionId: session.id,
          mode: String(body.mode ?? 'queue') as 'queue' | 'steer' | 'interrupt' | 'close',
          payload: String(body.payload ?? ''),
          requestedBy: String(body.requestedBy ?? 'runtime-api'),
          idempotencyKey: String(body.idempotencyKey ?? `${session.id}:${Date.now()}`),
        });
        return json(response, 202, { control });
      }
      if (parts[4] === 'close' && request.method === 'POST') return json(response, 200, { session: await this.supervisor.close(session.id, 'runtime-api') });
      if (parts.length === 4 && request.method === 'GET') return json(response, 200, { session });
      return json(response, 404, { error: 'not found' });
    } catch (error) {
      json(response, 400, { error: error instanceof Error ? error.message : String(error) });
    }
  }
}


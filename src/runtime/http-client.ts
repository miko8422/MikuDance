import type { ControlMode, InputEnvelope, ProviderProfile, SessionRecord, WakeRequest } from './contracts.js';

export interface RuntimeHttpClientOptions {
  baseUrl?: string;
  token?: string;
  fetchImpl?: typeof fetch;
}

export class RuntimeHttpClient {
  private readonly baseUrl: string;
  private readonly token?: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: RuntimeHttpClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? process.env.MIKUBOT_RUNTIME_URL ?? 'http://127.0.0.1:8768').replace(/\/$/, '');
    this.token = options.token ?? process.env.MIKUBOT_RUNTIME_TOKEN;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async health(): Promise<Record<string, unknown>> { return this.request('/api/runtime/health'); }
  async listSessions(): Promise<SessionRecord[]> { return (await this.request('/api/runtime/sessions')).sessions as SessionRecord[]; }
  async getSession(id: string): Promise<SessionRecord> { return (await this.request(`/api/runtime/sessions/${encodeURIComponent(id)}`)).session as SessionRecord; }
  async events(id: string, after = 0): Promise<unknown[]> { return (await this.request(`/api/runtime/sessions/${encodeURIComponent(id)}/events?after=${after}`)).events as unknown[]; }
  async archive(id: string): Promise<unknown> { return (await this.request(`/api/runtime/sessions/${encodeURIComponent(id)}/archive`)).archive; }
  async observe(id: string): Promise<string> { return String((await this.request(`/api/runtime/sessions/${encodeURIComponent(id)}/observe`, { method: 'POST' })).output ?? ''); }
  async close(id: string): Promise<SessionRecord> { return (await this.request(`/api/runtime/sessions/${encodeURIComponent(id)}/close`, { method: 'POST' })).session as SessionRecord; }
  async control(id: string, mode: ControlMode, payload: string, requestedBy = 'manager', idempotencyKey = `${id}:${Date.now()}`): Promise<unknown> {
    return (await this.request(`/api/runtime/sessions/${encodeURIComponent(id)}/controls`, { method: 'POST', body: { mode, payload, requestedBy, idempotencyKey } })).control;
  }
  async input(input: InputEnvelope): Promise<{ managerSessionId: string; wake: WakeRequest }> {
    return this.request('/api/runtime/manager/input', { method: 'POST', body: input }) as Promise<{ managerSessionId: string; wake: WakeRequest }>;
  }
  async switchManagerProfile(profile: ProviderProfile): Promise<SessionRecord> {
    return (await this.request('/api/runtime/manager/profile', { method: 'POST', body: profile })).session as SessionRecord;
  }
  async launchWorker(input: { cwd: string; task: string; title?: string; provider?: ProviderProfile; origin?: 'user_request' | 'manager_plan' }): Promise<SessionRecord> {
    return (await this.request('/api/runtime/manager/worker', { method: 'POST', body: input })).session as SessionRecord;
  }
  async terminalGrant(sessionId: string, principal = 'manager', scopes: Array<'read' | 'write'> = ['read', 'write']): Promise<Record<string, unknown>> {
    return (await this.request(`/api/runtime/sessions/${encodeURIComponent(sessionId)}/terminal-grant`, { method: 'POST', body: { principal, scopes } })).grant as Record<string, unknown>;
  }

  private async request(path: string, options: { method?: string; body?: unknown } = {}): Promise<any> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (options.body !== undefined) headers['content-type'] = 'application/json';
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: options.method ?? 'GET',
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(String(body.error ?? `Runtime API HTTP ${response.status}`));
    return body;
  }
}

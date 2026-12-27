import type { ExecutionBackend, ExecutionHandle, SessionSpec, SessionState } from './contracts.js';

/** Thin contract around Rex Terminal. The production client can call the Rex
 * CLI or server API. Keeping it injected makes the runtime testable and avoids
 * embedding Rex-specific command parsing in the session supervisor. */
export interface RexClient {
  create(spec: SessionSpec): Promise<{ terminalId: string }>;
  capture(terminalId: string): Promise<string>;
  send(terminalId: string, text: string): Promise<void>;
  wait(terminalId: string, timeoutMs?: number): Promise<SessionState>;
  close(terminalId: string): Promise<void>;
}

export class RexBackend implements ExecutionBackend {
  readonly id = 'rex' as const;

  constructor(private readonly client: RexClient) {}

  async create(spec: SessionSpec): Promise<ExecutionHandle> {
    const terminal = await this.client.create(spec);
    return { terminalId: terminal.terminalId, backend: this.id };
  }

  capture(handle: ExecutionHandle): Promise<string> {
    return this.client.capture(handle.terminalId);
  }

  send(handle: ExecutionHandle, text: string): Promise<void> {
    return this.client.send(handle.terminalId, text);
  }

  wait(handle: ExecutionHandle, timeoutMs?: number): Promise<SessionState> {
    return this.client.wait(handle.terminalId, timeoutMs);
  }

  close(handle: ExecutionHandle): Promise<void> {
    return this.client.close(handle.terminalId);
  }
}


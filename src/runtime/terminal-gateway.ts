import type { ControlMode, RuntimeEvent, SessionRecord } from './contracts.js';
import type { RuntimeStore } from './event-store.js';
import type { SessionSupervisor } from './session-supervisor.js';
import { newId } from './contracts.js';

export interface TerminalGrant {
  id: string;
  sessionId: string;
  principal: string;
  expiresAt: number;
  scopes: Array<'read' | 'write'>;
}

/** Local web-terminal boundary. The actual browser transport can use WebSocket
 * or SSE, while all reads and writes still pass through the supervisor. */
export class TerminalGateway {
  private readonly grants = new Map<string, TerminalGrant>();

  constructor(private readonly store: RuntimeStore, private readonly supervisor: SessionSupervisor) {}

  grant(sessionId: string, principal: string, scopes: TerminalGrant['scopes'], ttlMs = 30 * 60_000): TerminalGrant {
    this.supervisor.get(sessionId);
    const grant: TerminalGrant = { id: newId('grant'), sessionId, principal, scopes, expiresAt: Date.now() + ttlMs };
    this.grants.set(grant.id, grant);
    return grant;
  }

  private requireGrant(grantId: string, scope: 'read' | 'write'): TerminalGrant {
    const grant = this.grants.get(grantId);
    if (!grant || grant.expiresAt < Date.now() || !grant.scopes.includes(scope)) throw new Error('terminal grant is invalid or expired');
    return grant;
  }

  async capture(grantId: string): Promise<string> {
    const grant = this.requireGrant(grantId, 'read');
    return this.supervisor.observe(grant.sessionId, `terminal:${grant.principal}`);
  }

  send(grantId: string, text: string, mode: ControlMode = 'queue'): void {
    const grant = this.requireGrant(grantId, 'write');
    this.supervisor.queueControl({
      sessionId: grant.sessionId,
      mode,
      payload: text,
      requestedBy: `terminal:${grant.principal}`,
      idempotencyKey: `terminal:${grant.id}:${Date.now()}:${text.slice(0, 32)}`,
    });
  }

  revoke(grantId: string): void {
    this.grants.delete(grantId);
  }
}


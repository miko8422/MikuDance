// Pull `/api/manager/digest` from every online daemon into the registry.
// Manager bots are skipped: their chats are the manager conversation itself.
import { fetchDaemonIpc } from '../core/daemon-ipc-auth.js';
import { listOnlineDaemons } from '../utils/daemon-discovery.js';
import type { DigestResponse } from './digest.js';
import type { ManagerRegistry } from './registry.js';

export interface DaemonSyncResult {
  larkAppId: string;
  botName?: string;
  ok: boolean;
  manager?: boolean;
  sessions?: number;
  missing?: number;
  error?: string;
}

const TIMEOUT_MS = 8000;

/** `ownerOf(appId)` maps a profile's own executor bot to that profile. */
export async function syncRegistry(registry: ManagerRegistry, dataDir: string, ownerOf?: (larkAppId: string) => string | undefined): Promise<DaemonSyncResult[]> {
  const daemons = listOnlineDaemons(dataDir);
  return Promise.all(daemons.map(async (daemon): Promise<DaemonSyncResult> => {
    const base = { larkAppId: daemon.larkAppId, botName: daemon.botName };
    try {
      const response = await fetchDaemonIpc(daemon.ipcPort, '/api/manager/digest', { signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (response.status === 404) return { ...base, ok: false, error: 'daemon predates manager digest; restart it' };
      if (!response.ok) return { ...base, ok: false, error: `HTTP ${response.status}` };
      const body = await response.json() as DigestResponse;
      if (!body?.ok || !Array.isArray(body.sessions)) return { ...base, ok: false, error: 'bad digest' };
      if (body.manager) return { ...base, ok: true, manager: true, sessions: 0 };
      const applied = registry.applyDigest(daemon.larkAppId, body.sessions, body.observedAt, ownerOf?.(daemon.larkAppId));
      return { ...base, ok: true, sessions: applied.upserted, missing: applied.missing };
    } catch (error) {
      return { ...base, ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }));
}

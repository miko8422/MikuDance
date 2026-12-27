/** Manager synchronization through the Runtime API. */
import { RuntimeHttpClient } from '../runtime/index.js';

export interface DaemonSyncResult {
  runtime: string;
  ok: boolean;
  sessions?: number;
  error?: string;
}

/** Refreshes through Runtime API. The registry argument is retained only for
 * source compatibility with application plugins and is not used by runtime. */
export async function syncRegistry(_registry: unknown, _dataDir: string, _ownerOf?: (runtime: string) => string | undefined, client = new RuntimeHttpClient()): Promise<DaemonSyncResult[]> {
  try {
    const sessions = await client.listSessions();
    return [{ runtime: 'miku-runtime', ok: true, sessions: sessions.length }];
  } catch (error) {
    return [{ runtime: 'miku-runtime', ok: false, error: error instanceof Error ? error.message : String(error) }];
  }
}

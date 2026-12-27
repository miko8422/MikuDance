import { homedir } from 'node:os';
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ManagerRuntime, RexBackend, RexCliClient, RuntimeApi, SqliteRuntimeStore, SessionSupervisor, ProviderRegistry, defaultRuntimeDataPath } from './runtime/index.js';

const dataDir = process.env.MIKUBOT_RUNTIME_DATA_DIR ?? join(homedir(), '.mikubot');
const dataPath = process.env.MIKUBOT_RUNTIME_DB ?? defaultRuntimeDataPath(dataDir);
const cwd = process.env.MIKUBOT_MANAGER_CWD ?? process.cwd();
const port = Number(process.env.MIKUBOT_RUNTIME_PORT ?? 8768);
const host = process.env.MIKUBOT_RUNTIME_HOST ?? '127.0.0.1';
const pidFile = process.env.MIKUBOT_RUNTIME_PID_FILE ?? join(dataDir, 'runtime', 'runtime.pid');
mkdirSync(join(dataDir, 'runtime'), { recursive: true, mode: 0o700 });
writeFileSync(pidFile, `${process.pid}\n`, { mode: 0o600 });

const store = new SqliteRuntimeStore(dataPath);
const providers = new ProviderRegistry();
const backend = new RexBackend(new RexCliClient({ providerRegistry: providers }));
const supervisor = new SessionSupervisor(store, backend);
const manager = new ManagerRuntime(store, supervisor, {
  defaultCwd: cwd,
  isolationRoot: process.env.MIKUBOT_ISOLATION_ROOT ?? join(dataDir, 'isolated-sessions'),
});
const api = new RuntimeApi(store, supervisor, { token: process.env.MIKUBOT_RUNTIME_TOKEN, manager });

try {
  await api.listen(port, host);
} catch (error) {
  store.close();
  try { unlinkSync(pidFile); } catch {}
  throw error;
}
console.log(JSON.stringify({ ok: true, service: 'miku-runtime', host, port, dataPath }));

const shutdown = async () => {
  await api.close().catch(() => {});
  store.close();
  try { unlinkSync(pidFile); } catch {}
};
process.once('SIGINT', () => void shutdown().finally(() => process.exit(0)));
process.once('SIGTERM', () => void shutdown().finally(() => process.exit(0)));


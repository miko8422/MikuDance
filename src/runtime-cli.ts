#!/usr/bin/env node
import { homedir } from 'node:os';
import { join } from 'node:path';
import { defaultRuntimeDataPath, ProviderRegistry, SqliteRuntimeStore } from './runtime/index.js';

function dataPath(): string {
  const dataDir = process.env.MIKUBOT_RUNTIME_DATA_DIR ?? join(homedir(), '.mikubot');
  return process.env.MIKUBOT_RUNTIME_DB ?? defaultRuntimeDataPath(dataDir);
}

const [command = 'health'] = process.argv.slice(2);
if (command === 'health') {
  console.log(JSON.stringify({ ok: true, service: 'miku-runtime', dataPath: dataPath() }));
} else if (command === 'providers') {
  console.log(JSON.stringify({ providers: new ProviderRegistry().list().map(provider => ({ id: provider.id, capabilities: [...provider.capabilities] })) }, null, 2));
} else if (command === 'sessions' || command === 'archives') {
  const store = new SqliteRuntimeStore(dataPath());
  try {
    console.log(JSON.stringify(command === 'sessions' ? store.listSessions() : store.listArchives(), null, 2));
  } finally {
    store.close();
  }
} else if (command === 'serve') {
  await import('./runtime-server.js');
} else {
  console.error(`unknown command: ${command}`);
  process.exitCode = 1;
}


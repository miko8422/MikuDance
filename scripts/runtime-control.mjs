#!/usr/bin/env node
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const dataDir = process.env.MIKUBOT_RUNTIME_DATA_DIR ?? join(homedir(), '.mikubot');
const pidFile = process.env.MIKUBOT_RUNTIME_PID_FILE ?? join(dataDir, 'runtime', 'runtime.pid');
const command = process.argv[2] ?? 'status';

function readPid() {
  if (!existsSync(pidFile)) return undefined;
  const value = Number(readFileSync(pidFile, 'utf8').trim());
  return Number.isInteger(value) && value > 0 ? value : undefined;
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

const pid = readPid();
if (command === 'status') {
  console.log(JSON.stringify({ running: pid !== undefined && alive(pid), pid: pid ?? null, pidFile }));
  process.exit(0);
}
if (command === 'stop') {
  if (pid === undefined || !alive(pid)) {
    if (existsSync(pidFile)) unlinkSync(pidFile);
    console.log(JSON.stringify({ stopped: false, reason: 'not-running', pidFile }));
    process.exit(0);
  }
  process.kill(pid, 'SIGTERM');
  console.log(JSON.stringify({ stopped: true, pid }));
  process.exit(0);
}
console.error(`unknown runtime control command: ${command}`);
process.exit(2);

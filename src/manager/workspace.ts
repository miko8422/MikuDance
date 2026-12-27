// Materialise one user's ManagerBot folder: instruction files (protocol +
// identity + memory + handoff), memory/MEMORY.md, and their persona as the
// miku-runtime per-chat role of their DM. Called at registration, on first DM, after
// explicit memory edits and at every session rotation.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { INSTRUCTION_FILES, renderUserAgentsMd } from './agents-md.js';
import { renderMemory, writeMemoryFile, type MemoryStore } from './memory.js';
import type { EpochStore } from './lifecycle.js';
import { userFolder, type ManagerUser } from './users.js';
import { readRoleProfileEntry } from '../services/role-profile-store.js';

export interface WorkspaceDeps {
  dataDir: string;
  managerAppId?: string;
  memory: MemoryStore;
  epochs: EpochStore;
}

/** Write a file only when its content changed (avoids churning mtimes). */
function writeIfChanged(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  if (existsSync(file) && readFileSync(file, 'utf8') === content) return;
  writeFileSync(file, content);
}

export function writeUserFolder(user: ManagerUser, deps: WorkspaceDeps): string {
  const folder = userFolder(user);
  mkdirSync(join(folder, 'memory'), { recursive: true, mode: 0o700 });
  const memories = deps.memory.list(user.userId);
  const handoff = deps.epochs.handoff(user.userId)?.content;
  const text = renderUserAgentsMd({ kind: user.kind, name: user.name, role: user.role, memory: renderMemory(memories), handoff, roots: user.roots });
  for (const name of INSTRUCTION_FILES) writeIfChanged(join(folder, name), text);
  writeMemoryFile(folder, memories);
  for (const root of user.roots) mkdirSync(root, { recursive: true });
  applyPersona(user, deps);
  return folder;
}

/** Per-chat role file: the user's chosen profile overrides the bot-wide role. */
export function applyPersona(user: ManagerUser, deps: Pick<WorkspaceDeps, 'dataDir' | 'managerAppId'>): void {
  if (!deps.managerAppId || !user.dmChatId || !user.settings.persona) return;
  const content = readRoleProfileEntry(deps.dataDir, user.settings.persona, deps.managerAppId);
  if (content === null) throw new Error(`role profile "${user.settings.persona}" has no entry for the manager bot`);
  writeIfChanged(join(deps.dataDir, 'roles', deps.managerAppId, `${user.dmChatId}.md`), `${content.trim()}\n`);
}

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { SessionKind } from './contracts.js';

export type RuntimeCapability =
  | 'runtime:control'
  | 'session:spawn'
  | 'session:observe'
  | 'archive:read'
  | 'workspace:readwrite'
  | 'terminal:write'
  | 'user:notify';

export interface IsolationLayout {
  root: string;
  configRoot: string;
  codexHome: string;
  mcpRoot: string;
  skillsRoot: string;
  workspaceRoot: string;
  memoryNamespace: string;
  capabilities: RuntimeCapability[];
}

const MANAGER_CAPABILITIES: RuntimeCapability[] = ['runtime:control', 'session:spawn', 'session:observe', 'archive:read', 'workspace:readwrite', 'terminal:write', 'user:notify'];
const WORKER_CAPABILITIES: RuntimeCapability[] = ['workspace:readwrite', 'terminal:write'];

export class IsolationManager {
  constructor(private readonly root: string) {}

  create(kind: SessionKind, sessionId: string): IsolationLayout {
    const layoutRoot = join(this.root, kind, sessionId);
    const layout: IsolationLayout = {
      root: layoutRoot,
      configRoot: join(layoutRoot, 'config'),
      codexHome: join(layoutRoot, 'codex-home'),
      mcpRoot: join(layoutRoot, 'mcp'),
      skillsRoot: join(layoutRoot, 'skills'),
      workspaceRoot: join(layoutRoot, 'workspace'),
      memoryNamespace: `miku:${kind}:${sessionId}`,
      capabilities: [...(kind === 'manager' ? MANAGER_CAPABILITIES : WORKER_CAPABILITIES)],
    };
    for (const path of [layout.root, layout.configRoot, layout.codexHome, layout.mcpRoot, layout.skillsRoot, layout.workspaceRoot]) {
      mkdirSync(path, { recursive: true, mode: 0o700 });
    }
    return layout;
  }

  environment(layout: IsolationLayout, base: NodeJS.ProcessEnv = process.env): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(base)) if (value !== undefined) env[key] = value;
    env.CODEX_HOME = layout.codexHome;
    env.MIKUBOT_CONFIG_ROOT = layout.configRoot;
    env.MIKUBOT_MCP_ROOT = layout.mcpRoot;
    env.MIKUBOT_SKILLS_ROOT = layout.skillsRoot;
    env.MIKUBOT_MEMORY_NAMESPACE = layout.memoryNamespace;
    env.MIKUBOT_CAPABILITIES = layout.capabilities.join(',');
    return env;
  }

  assert(layout: IsolationLayout, capability: RuntimeCapability): void {
    if (!layout.capabilities.includes(capability)) throw new Error(`capability denied: ${capability}`);
  }
}


import type { ProviderAdapter, ProviderProfile, SessionState } from './contracts.js';

class CliProviderAdapter implements ProviderAdapter {
  readonly capabilities: ReadonlySet<'queue' | 'steer' | 'interrupt' | 'status' | 'resume'>;

  constructor(
    readonly id: ProviderAdapter['id'],
    private readonly command: string,
    capabilities: Array<'queue' | 'steer' | 'interrupt' | 'status' | 'resume'>,
  ) {
    this.capabilities = new Set(capabilities);
  }

  buildCommand(profile: ProviderProfile): { bin: string; args: string[] } {
    const args: string[] = [];
    if (profile.model) args.push('--model', profile.model);
    return { bin: this.command, args };
  }

  normalizeState(raw: string): SessionState {
    const value = raw.toLowerCase();
    if (value.includes('error') || value.includes('failed')) return 'failed';
    if (value.includes('blocked') || value.includes('approval')) return 'blocked';
    if (value.includes('wait') || value.includes('input')) return 'waiting_input';
    if (value.includes('done') || value.includes('complete')) return 'completed';
    if (value.includes('work') || value.includes('run')) return 'working';
    return 'idle';
  }
}

export const codexProvider = new CliProviderAdapter('codex', 'codex', ['queue', 'steer', 'interrupt', 'status', 'resume']);
export const claudeProvider = new CliProviderAdapter('claude', 'claude', ['queue', 'interrupt', 'status', 'resume']);
export const agyProvider = new CliProviderAdapter('agy', 'agy', ['queue', 'interrupt', 'status']);

export class ProviderRegistry {
  private readonly adapters = new Map<string, ProviderAdapter>();

  constructor(adapters: ProviderAdapter[] = [codexProvider, claudeProvider, agyProvider]) {
    for (const adapter of adapters) this.adapters.set(adapter.id, adapter);
  }

  get(id: string): ProviderAdapter {
    const adapter = this.adapters.get(id);
    if (!adapter) throw new Error(`provider adapter not registered: ${id}`);
    return adapter;
  }

  list(): ProviderAdapter[] {
    return [...this.adapters.values()];
  }
}


import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ProviderRegistry } from './providers.js';
import type { RexClient } from './rex-backend.js';
import type { SessionSpec, SessionState } from './contracts.js';

const execFileAsync = promisify(execFile);

export interface RexCliClientOptions {
  bin?: string;
  providerRegistry: ProviderRegistry;
  runCommand?: (bin: string, args: string[]) => Promise<string>;
}

/** Rex CLI implementation using its stable shell automation commands. Rex's
 * server API remains available for richer status events, while this client is
 * enough for create/capture/send/wait/close. */
export class RexCliClient implements RexClient {
  private readonly bin: string;
  constructor(private readonly options: RexCliClientOptions) {
    this.bin = options.bin ?? 'rex';
  }

  async create(spec: SessionSpec): Promise<{ terminalId: string }> {
    const provider = this.options.providerRegistry.get(spec.provider.provider);
    const command = provider.buildCommand(spec.provider);
    const result = await this.run(['new', '--json', '--cwd', spec.cwd, '--', command.bin, ...command.args]);
    const parsed = JSON.parse(result) as { block_ids?: string[]; session_id?: string };
    const terminalId = parsed.block_ids?.[0] ?? parsed.session_id;
    if (!terminalId) throw new Error('Rex did not return a terminal or session id');
    return { terminalId };
  }

  async capture(terminalId: string): Promise<string> {
    return this.run(['capture', '-b', terminalId, '--trim']);
  }

  async send(terminalId: string, text: string): Promise<void> {
    await this.run(['send', '--submit', '-b', terminalId, text]);
  }

  async wait(terminalId: string, timeoutMs = 60_000): Promise<SessionState> {
    await this.run(['wait', '--for', `${Math.max(1, Math.ceil(timeoutMs / 1000))}s`, terminalId]);
    return 'completed';
  }

  async close(terminalId: string): Promise<void> {
    await this.run(['api', 'call', 'block.close', JSON.stringify({ block_id: terminalId })]);
  }

  private async run(args: string[]): Promise<string> {
    if (this.options.runCommand) return this.options.runCommand(this.bin, args);
    try {
      const result = await execFileAsync(this.bin, args, { maxBuffer: 8 * 1024 * 1024 });
      return String(result.stdout ?? '').trim();
    } catch (error) {
      const detail = error as { stderr?: string; message?: string };
      throw new Error(`rex command failed: ${(detail.stderr ?? detail.message ?? String(error)).trim()}`);
    }
  }
}


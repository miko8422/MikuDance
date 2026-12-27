import { describe, expect, it } from 'vitest';
import { parseEnvFile, parseManagerArgs } from '../src/manager/cli.js';
import { renderManagerAgentsMd } from '../src/manager/agents-md.js';

describe('miku-runtime manager cli helpers', () => {
  it('parses value and boolean flags in both spellings', () => {
    const args = parseManagerArgs(['--cwd', '/tmp/x', '--task=修复 bug', '--alive', 'ref']);
    expect('error' in args).toBe(false);
    if ('error' in args) return;
    expect(args.flags.get('--cwd')).toBe('/tmp/x');
    expect(args.flags.get('--task')).toBe('修复 bug');
    expect(args.flags.get('--alive')).toBe(true);
    expect(args.positional).toEqual(['ref']);
    expect(parseManagerArgs(['--cwd'])).toEqual({ error: '--cwd requires a value' });
  });

  it('reads quoted .env values', () => {
    expect(parseEnvFile('# c\nAPP_ID="cli_a"\nMANAGER_APP_SECRET=abc\nexport X=\'y\'\n')).toEqual({ APP_ID: 'cli_a', MANAGER_APP_SECRET: 'abc', X: 'y' });
  });

  it('renders the manager protocol with the mood-emoji rule', () => {
    const md = renderManagerAgentsMd();
    expect(md).toContain('--react <EMOJI>');
    expect(md).toContain('FINGERHEART');
    expect(md).toContain('miku-runtime manager launch');
    expect(md).toContain('clickable link');
  });
});

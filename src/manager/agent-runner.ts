// One-shot, non-interactive agent jobs for the manager (memory curation, daily
// briefs, watch briefs). They run outside any conversation session: read-only,
// ephemeral (no saved session), in the target user's own folder, and return
// structured output that host code applies. The job never writes files itself.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export type AgentEngine = 'codex' | 'claude-code';

export interface AgentJob {
  engine?: AgentEngine;
  /** The user's own folder; the job runs (read-only) there. */
  cwd: string;
  prompt: string;
  /** JSON Schema for the final answer (codex --output-schema). */
  schema?: Record<string, unknown>;
  timeoutMs?: number;
  /** Binary override (tests / custom installs). */
  bin?: string;
}

export type AgentRunner = (job: AgentJob) => Promise<string>;

function run(bin: string, args: string[], cwd: string, input: string, timeoutMs: number): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(bin, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error(`agent job timed out after ${Math.round(timeoutMs / 1000)}s`)); }, timeoutMs);
    child.stdout.on('data', c => { stdout += String(c); });
    child.stderr.on('data', c => { stderr = (stderr + String(c)).slice(-4000); });
    child.on('error', err => { clearTimeout(timer); reject(err); });
    child.on('exit', code => { clearTimeout(timer); resolveRun({ code: code ?? 1, stdout, stderr }); });
    child.stdin.end(input);
  });
}

/** Default runner: `codex exec` (or `claude -p`) as a child process. */
export const runAgentJob: AgentRunner = async (job) => {
  const engine = job.engine ?? 'codex';
  const timeoutMs = job.timeoutMs ?? 10 * 60_000;
  if (engine === 'claude-code') {
    const prompt = job.schema
      ? `${job.prompt}\n\nReply with ONLY a JSON value matching this JSON Schema, no prose:\n${JSON.stringify(job.schema)}`
      : job.prompt;
    const res = await run(job.bin ?? 'claude', ['-p', '--output-format', 'text', '--permission-mode', 'plan'], job.cwd, prompt, timeoutMs);
    if (res.code !== 0) throw new Error(`claude job failed (exit ${res.code}): ${res.stderr.trim().split('\n').pop() ?? ''}`);
    return res.stdout.trim();
  }
  const dir = mkdtempSync(join(tmpdir(), 'mikudance-job-'));
  try {
    const out = join(dir, 'last.txt');
    const args = ['exec', '--ephemeral', '--skip-git-repo-check', '-s', 'read-only', '-C', job.cwd, '-o', out];
    if (job.schema) {
      const schemaFile = join(dir, 'schema.json');
      writeFileSync(schemaFile, JSON.stringify(job.schema));
      args.push('--output-schema', schemaFile);
    }
    args.push('-');
    const res = await run(job.bin ?? 'codex', args, job.cwd, job.prompt, timeoutMs);
    if (res.code !== 0) throw new Error(`codex job failed (exit ${res.code}): ${res.stderr.trim().split('\n').slice(-2).join(' | ')}`);
    let text = '';
    try { text = readFileSync(out, 'utf8').trim(); } catch { text = res.stdout.trim(); }
    if (!text) throw new Error('codex job returned no answer');
    return text;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

/** Parse a JSON answer, tolerating a ```json fence around it. */
export function parseJsonAnswer<T>(text: string): T {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  return JSON.parse((fenced ? fenced[1]! : text).trim()) as T;
}

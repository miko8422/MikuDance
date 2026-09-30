import { afterEach, describe, expect, it } from 'vitest';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanPromptText, parseTranscriptLines, readTranscriptDigest } from '../src/manager/transcript.js';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const codexUser = (text: string, ts: string) => JSON.stringify({
  timestamp: ts, type: 'event_msg',
  payload: { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text }] } },
});
const codexDone = (text: string, ts: string) => JSON.stringify({
  timestamp: ts, type: 'event_msg', payload: { type: 'task_complete', last_agent_message: text },
});

describe('manager transcript digest', () => {
  it('keeps only the human request out of a botmux headless envelope', () => {
    const raw = '<session_id>abc</session_id>\n<role context="team">persona</role>\n<botmux_reminder>no send</botmux_reminder>\n'
      + '<user_message>\n<botmux_headless_session trusted="true">\nheadless rules\n</botmux_headless_session>\n修复登录超时的问题\n</user_message>';
    expect(cleanPromptText(raw)).toBe('修复登录超时的问题');
    expect(cleanPromptText('plain terminal input')).toBe('plain terminal input');
  });

  it('extracts the task from a trigger envelope', () => {
    const raw = '<user_message>\n<botmux_headless_session trusted="true">rules</botmux_headless_session>\n'
      + '<botmux_task trusted="true">\nCreate hello.txt\n</botmux_task>\n<botmux_http_response_mode>x</botmux_http_response_mode>\n'
      + 'Headless request received from the local Botmux CLI.\n<botmux_headless_request>{json}</botmux_headless_request>\n</user_message>';
    expect(cleanPromptText(raw)).toBe('Create hello.txt');
  });

  it('tracks first and latest Codex request plus the last reply', () => {
    const d = parseTranscriptLines('codex', [
      codexUser('<user_message>build the API</user_message>', '2026-09-30T10:00:00Z'),
      codexDone('API skeleton done', '2026-09-30T10:05:00Z'),
      'not json',
      codexUser('also add tests', '2026-09-30T11:00:00Z'),
    ]);
    expect(d.firstUserText).toBe('build the API');
    expect(d.latestUserText).toBe('also add tests');
    expect(d.latestUserAt).toBe(Date.parse('2026-09-30T11:00:00Z'));
    expect(d.latestReplyText).toBe('API skeleton done');
  });

  it('ignores Claude tool results and sidechains', () => {
    const d = parseTranscriptLines('claude', [
      JSON.stringify({ type: 'user', timestamp: '2026-09-30T10:00:00Z', message: { content: 'refactor parser' } }),
      JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: 'x' }] } }),
      JSON.stringify({ type: 'user', isSidechain: true, message: { content: 'subagent prompt' } }),
      JSON.stringify({ type: 'assistant', timestamp: '2026-09-30T10:01:00Z', message: { content: [{ type: 'text', text: 'done' }] } }),
    ]);
    expect(d.latestUserText).toBe('refactor parser');
    expect(d.latestReplyText).toBe('done');
  });

  it('reads appended lines incrementally and survives a torn trailing line', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mgr-transcript-')); dirs.push(dir);
    const file = join(dir, 'rollout.jsonl');
    writeFileSync(file, `${codexUser('第一个需求', '2026-09-30T10:00:00Z')}\n`);
    expect(readTranscriptDigest(file, 'codex')?.latestUserText).toBe('第一个需求');
    const next = codexUser('终端里直接输入的新要求', '2026-09-30T12:00:00Z');
    appendFileSync(file, next.slice(0, 40));
    expect(readTranscriptDigest(file, 'codex')?.latestUserText).toBe('第一个需求');
    appendFileSync(file, `${next.slice(40)}\n`);
    const d = readTranscriptDigest(file, 'codex');
    expect(d?.firstUserText).toBe('第一个需求');
    expect(d?.latestUserText).toBe('终端里直接输入的新要求');
  });
});

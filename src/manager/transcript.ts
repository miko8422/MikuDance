// Transcript digest for manager_bot: what a session was asked first, what it was
// asked most recently, and what it last answered. Reads the CLI's own transcript
// so input typed directly into the web terminal is covered, not only messages
// that went through Feishu.
//
// Parsing is pure (parseTranscriptLines) for tests; readTranscriptDigest adds an
// append-only incremental cache so a 60s sync loop doesn't re-read large files.
import { closeSync, openSync, readSync, statSync } from 'node:fs';

export interface TranscriptDigest {
  firstUserText?: string;
  latestUserText?: string;
  latestUserAt?: number;
  latestReplyText?: string;
  latestReplyAt?: number;
}

export type DigestTranscriptKind = 'codex' | 'claude';

const MAX_TEXT = 2000;

/** Strip miku-runtime/CLI envelopes and keep only what the human actually asked. */
export function cleanPromptText(raw: string): string {
  let text = raw;
  const open = text.indexOf('<user_message>');
  const close = text.lastIndexOf('</user_message>');
  if (open >= 0 && close > open) text = text.slice(open + '<user_message>'.length, close);
  // Trigger/headless turns carry the real instruction in the runtime envelope.
  // Accept the legacy envelope while old transcripts are still being read.
  const task = text.match(/<(?:miku_task|botmux_task)\b[^>]*>([\s\S]*?)<\/(?:miku_task|botmux_task)>/);
  if (task) text = task[1]!;
  text = text
    .replace(/^Headless request received from the local (?:MikuBot Runtime|Botmux) CLI\.$/m, '')
    .replace(/<(?:miku-runtime|botmux)_[a-z_]+\b[^>]*>[\s\S]*?<\/(?:miku-runtime|botmux)_[a-z_]+>/g, '')
    .replace(/<(session_id|environment_context|system-reminder|role)\b[^>]*>[\s\S]*?<\/\1>/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT - 1)}…` : text;
}

function clip(text: string): string {
  const t = text.trim();
  return t.length > MAX_TEXT ? `${t.slice(0, MAX_TEXT - 1)}…` : t;
}

function timeOf(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

function textParts(content: unknown, types: readonly string[]): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((part: any) => part && types.includes(part.type) && typeof part.text === 'string')
    .map((part: any) => part.text as string)
    .join('\n');
}

function applyUser(d: TranscriptDigest, raw: string, at: number | undefined): void {
  const text = cleanPromptText(raw);
  if (!text) return;
  d.firstUserText ??= text;
  d.latestUserText = text;
  d.latestUserAt = at ?? d.latestUserAt;
}

function applyReply(d: TranscriptDigest, raw: string, at: number | undefined): void {
  const text = clip(raw);
  if (!text) return;
  d.latestReplyText = text;
  d.latestReplyAt = at ?? d.latestReplyAt;
}

/** Fold transcript JSONL lines into `digest` (mutated and returned). */
export function parseTranscriptLines(
  kind: DigestTranscriptKind,
  lines: Iterable<string>,
  digest: TranscriptDigest = {},
): TranscriptDigest {
  for (const line of lines) {
    if (!line.trim()) continue;
    let o: any;
    try { o = JSON.parse(line); } catch { continue; }
    const at = timeOf(o?.timestamp);
    if (kind === 'codex') {
      const p = o?.payload;
      if (o?.type !== 'event_msg' || !p) continue;
      if (p.type === 'item_completed' && p.item?.type === 'UserMessage') {
        applyUser(digest, textParts(p.item.content, ['text']), at);
      } else if (p.type === 'task_complete' && typeof p.last_agent_message === 'string') {
        applyReply(digest, p.last_agent_message, at);
      }
    } else {
      if (o?.isSidechain || o?.isMeta) continue;
      const content = o?.message?.content;
      if (o?.type === 'user') {
        // tool_result turns are machine input, not a human request.
        if (Array.isArray(content) && content.some((c: any) => c?.type === 'tool_result')) continue;
        applyUser(digest, textParts(content, ['text']), at);
      } else if (o?.type === 'assistant') {
        const text = textParts(content, ['text']);
        if (text.trim()) applyReply(digest, text, at);
      }
    }
  }
  return digest;
}

interface CacheEntry { offset: number; ino: number; digest: TranscriptDigest; }
const cache = new Map<string, CacheEntry>();
const CHUNK = 1 << 20;

/** Incrementally digest an append-only transcript; null when unreadable. */
export function readTranscriptDigest(path: string, kind: DigestTranscriptKind): TranscriptDigest | null {
  let st;
  try { st = statSync(path); } catch { return null; }
  let entry = cache.get(path);
  if (!entry || entry.ino !== st.ino || st.size < entry.offset) {
    entry = { offset: 0, ino: st.ino, digest: {} };
  }
  if (st.size > entry.offset) {
    let fd: number | undefined;
    try {
      fd = openSync(path, 'r');
      // Split on the newline byte: it never occurs inside a multi-byte UTF-8
      // sequence, so decoding whole lines can't tear a character.
      let pending = Buffer.alloc(0);
      let offset = entry.offset;
      const buf = Buffer.alloc(CHUNK);
      while (offset < st.size) {
        const n = readSync(fd, buf, 0, Math.min(CHUNK, st.size - offset), offset);
        if (n <= 0) break;
        offset += n;
        pending = Buffer.concat([pending, buf.subarray(0, n)]);
        const cut = pending.lastIndexOf(0x0a);
        if (cut < 0) continue;
        parseTranscriptLines(kind, pending.toString('utf8', 0, cut).split('\n'), entry.digest);
        pending = pending.subarray(cut + 1);
      }
      // Leave a trailing partial line for the next read.
      entry.offset = offset - pending.length;
    } catch {
      return entry.digest;
    } finally {
      if (fd !== undefined) try { closeSync(fd); } catch { /* best effort */ }
    }
  }
  cache.set(path, entry);
  return { ...entry.digest };
}

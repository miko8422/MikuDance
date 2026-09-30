// Per-daemon session digest served on `GET /api/manager/digest`. The manager
// registry is built only from these digests, so it never reads another bot's
// session store directly.
import type { SessionRow } from '../core/dashboard-rows.js';
import type { Session } from '../types.js';
import { resolveSessionTranscriptPath } from '../services/transcript-resolver.js';
import { cleanPromptText, readTranscriptDigest, type DigestTranscriptKind } from './transcript.js';

export interface SessionDigest {
  sessionId: string;
  larkAppId: string;
  cliId?: string;
  title?: string;
  workingDir?: string;
  /** 'closed' or the live runtime state (working / idle / dormant / …). */
  runtime: string;
  alive: boolean;
  headless: boolean;
  createdAt?: number;
  lastActivityAt?: number;
  closedAt?: number;
  firstUserText?: string;
  latestUserText?: string;
  latestUserAt?: number;
  latestReplyText?: string;
  latestReplyAt?: number;
  todos?: { done: number; total: number; current?: string };
  attention?: string;
}

export interface DigestResponse {
  ok: true;
  larkAppId: string;
  manager: boolean;
  observedAt: number;
  sessions: SessionDigest[];
}

/** Closed rows carry no live data; cap them so a long history stays cheap. */
const MAX_CLOSED = 300;

function transcriptDigest(row: SessionRow, session: Session | undefined) {
  const found = resolveSessionTranscriptPath({
    cliId: row.cliId,
    sessionId: row.sessionId,
    cliSessionId: session?.cliSessionId,
    cwd: row.workingDir,
    larkAppId: row.larkAppId,
  });
  if (!found || (found.kind !== 'codex' && found.kind !== 'claude')) return null;
  return readTranscriptDigest(found.path, found.kind as DigestTranscriptKind);
}

function later(a: number | undefined, b: number | undefined): boolean {
  return (a ?? 0) >= (b ?? 0);
}

export function buildSessionDigests(
  rows: SessionRow[],
  sessionsById: Map<string, Session>,
): SessionDigest[] {
  const alive = rows.filter(row => row.status !== 'closed');
  const closed = rows
    .filter(row => row.status === 'closed')
    .sort((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0))
    .slice(0, MAX_CLOSED);
  const out: SessionDigest[] = [];
  for (const row of [...alive, ...closed]) {
    const isAlive = row.status !== 'closed';
    const digest: SessionDigest = {
      sessionId: row.sessionId,
      larkAppId: row.larkAppId,
      cliId: row.cliId,
      title: row.title,
      workingDir: row.workingDir,
      runtime: String(row.status),
      alive: isAlive,
      headless: !!row.headless,
      createdAt: row.spawnedAt || undefined,
      lastActivityAt: row.lastMessageAt || undefined,
      closedAt: row.closedAt,
    };
    if (isAlive) {
      const t = transcriptDigest(row, sessionsById.get(row.sessionId));
      digest.firstUserText = t?.firstUserText;
      // The transcript sees terminal input; the preview sees queued Feishu
      // input the CLI hasn't consumed yet. Take whichever is newer.
      if (t?.latestUserText && later(t.latestUserAt, row.previewUserAt ?? undefined)) {
        digest.latestUserText = t.latestUserText;
        digest.latestUserAt = t.latestUserAt;
      } else if (row.previewUserFullText) {
        digest.latestUserText = cleanPromptText(row.previewUserFullText) || undefined;
        digest.latestUserAt = row.previewUserAt ?? undefined;
      }
      if (t?.latestReplyText && later(t.latestReplyAt, row.previewBotAt ?? undefined)) {
        digest.latestReplyText = t.latestReplyText;
        digest.latestReplyAt = t.latestReplyAt;
      } else if (row.previewBotFullText) {
        digest.latestReplyText = row.previewBotFullText;
        digest.latestReplyAt = row.previewBotAt ?? undefined;
      }
      if (row.openTodos) {
        const current = row.openTodos.items.find(i => i.status === 'in_progress')?.text;
        digest.todos = { done: row.openTodos.done, total: row.openTodos.total, current };
      }
      if (row.agentAttention?.reason) digest.attention = row.agentAttention.reason;
    }
    out.push(digest);
  }
  return out;
}

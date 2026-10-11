// Session watchers: a user asks manager_bot to watch a session; when it
// finishes a turn, closes, or asks for the user, the manager daemon writes a
// short brief with a one-shot agent job in the watcher's persona (outside their
// conversation), posts it to their DM and buzzes it as an in-app urgent message
// to the user who set the watch. If the brief job fails, a plain notice is
// posted and buzzed instead, so the alert is never lost.
import { parseJsonAnswer, type AgentRunner } from './agent-runner.js';
import { resolveReactionEmoji } from '../im/lark/reaction-emoji.js';
import type { ManagerRegistry, RegistrySession, Watch, WatchFireKind } from './registry.js';

/** Runtime states in which a session is not doing anything on its own. */
const RESTING = new Set(['idle', 'dormant', 'limited']);

export interface FiredWatch { watch: Watch; kind: WatchFireKind; session?: RegistrySession; }

/** Decide which active watches fire now, given fresh registry state. */
export function dueWatches(watches: Watch[], sessionOf: (id: string) => RegistrySession | undefined): FiredWatch[] {
  const out: FiredWatch[] = [];
  for (const watch of watches) {
    if (watch.status !== 'active') continue;
    const session = sessionOf(watch.sessionId);
    if (!session) continue; // not synced yet
    if (!session.alive || session.missing) { out.push({ watch, kind: 'closed', session }); continue; }
    if (session.attention) { out.push({ watch, kind: 'needs_you', session }); continue; }
    const newTurn = (session.latestReplyAt ?? 0) > watch.baselineReplyAt;
    if (newTurn && RESTING.has(session.runtime ?? '')) out.push({ watch, kind: 'done', session });
  }
  return out;
}

function clip(text: string | undefined, max: number): string {
  if (!text) return '(none)';
  const t = text.trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

const KIND_TEXT: Record<WatchFireKind, string> = {
  done: 'finished its turn and is now idle',
  closed: 'was closed',
  needs_you: 'stopped and is asking for the user',
};

/** Prompt for the one-shot brief job. */
export function watchBriefPrompt(f: FiredWatch, persona: string): string {
  const s = f.session;
  return [
    'You are ManagerBot. A coding session the user asked you to watch just changed state. Write the user a',
    'quick brief, in character: which session, what it was for, how it ended (done / needs input / problem),',
    'and the key result from its latest reply. 2–5 sentences, in Chinese, Feishu-card markdown (bold, links).',
    'emoji: one Feishu reaction type for your mood (e.g. DONE, THUMBSUP, THINKING, SWEAT).',
    '<persona>',
    persona.trim() || 'A warm, capable assistant.',
    '</persona>',
    '',
    `session: ${f.watch.sessionId.slice(0, 8)} "${s?.title ?? ''}"`,
    `project / folder: ${s?.project ?? '?'} / ${s?.cwd ?? '?'}`,
    `status: ${KIND_TEXT[f.kind]}${f.kind === 'needs_you' && s?.attention ? ` — ${s.attention}` : ''}`,
    f.watch.note ? `the user's note when watching: ${f.watch.note}` : undefined,
    `original task: ${clip(s?.originalTask, 600)}`,
    `latest request: ${clip(s?.latestRequest, 600)}`,
    `latest reply: ${clip(s?.latestReply, 1500)}`,
  ].filter(Boolean).join('\n');
}

export const WATCH_BRIEF_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['markdown', 'emoji'],
  properties: { markdown: { type: 'string' }, emoji: { type: 'string' } },
} as const;

/** Plain fallback notice. */
export function watchFallbackText(f: FiredWatch): string {
  const s = f.session;
  return [
    `🔔 ${s?.title || f.watch.sessionId.slice(0, 8)} ${f.kind === 'done' ? '已完成' : f.kind === 'closed' ? '已关闭' : '需要你处理'}`,
    s?.project ? `项目 ${s.project}` : undefined,
    f.kind === 'needs_you' && s?.attention ? `原因：${s.attention}` : undefined,
    s?.latestReply ? `最新回复：${clip(s.latestReply, 400)}` : undefined,
  ].filter(Boolean).join('\n');
}

export interface WatchDeliveryDeps {
  runAgent: AgentRunner;
  /** Folder of the watcher's ManagerBot (the job runs read-only there). */
  cwd: string;
  persona: string;
  /** open_ids (manager app) to buzz: the member who set it, or a group's notify list. */
  recipientOpenIds: string[];
  /** Post markdown to the watch's chat; returns the message id. */
  post(markdown: string): Promise<string>;
  react(messageId: string, emoji: string): Promise<void>;
  urgent(messageId: string, openIds: string[]): Promise<void>;
  log(message: string): void;
}

export async function deliverFiredWatch(registry: Pick<ManagerRegistry, 'setWatchDelivery'>, f: FiredWatch, deps: WatchDeliveryDeps): Promise<string> {
  let messageId: string;
  let outcome: string;
  try {
    const answer = await deps.runAgent({ cwd: deps.cwd, prompt: watchBriefPrompt(f, deps.persona), schema: WATCH_BRIEF_SCHEMA as unknown as Record<string, unknown>, timeoutMs: 5 * 60_000 });
    const brief = parseJsonAnswer<{ markdown: string; emoji: string }>(answer);
    if (!brief.markdown?.trim()) throw new Error('empty brief');
    messageId = await deps.post(brief.markdown);
    const emoji = resolveReactionEmoji(brief.emoji);
    if (emoji) await deps.react(messageId, emoji).catch(() => {});
    outcome = `brief ${messageId}`;
  } catch (err) {
    messageId = await deps.post(watchFallbackText(f));
    outcome = `fallback ${messageId} (${err instanceof Error ? err.message : String(err)})`;
  }
  if (deps.recipientOpenIds.length) {
    try { await deps.urgent(messageId, deps.recipientOpenIds); outcome += ', buzzed'; }
    catch (err) { outcome += `, buzz failed: ${err instanceof Error ? err.message : String(err)}`; }
  } else {
    outcome += ', not buzzed (no recipient)';
  }
  registry.setWatchDelivery(f.watch.watchId, outcome);
  deps.log(`[manager] watch ${f.watch.watchId} (${f.kind}): ${outcome}`);
  return outcome;
}

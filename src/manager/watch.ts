// Session watchers: the user asks manager_bot to watch a session; when it
// finishes a turn, closes, or asks for the user, the manager daemon wakes
// manager_bot in the user's chat to write a short brief, then buzzes that
// brief as an in-app urgent message. If manager_bot can't be woken or never
// answers, the daemon sends a plain notice itself so the alert is never lost.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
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

/** The wake-up turn manager_bot receives when a watch fires. */
export function watchBriefInstruction(f: FiredWatch): string {
  const s = f.session;
  return [
    '[watcher] A session the user asked you to watch just changed state. This message comes from the',
    'watcher, not from the user. Write the user a quick brief, in character: which session, what it was',
    'for, how it ended (done / needs input / problem), and the key result from its latest reply. 2–5',
    'sentences. Send it with `botmux send` as usual (with your --react mood). Do not launch or close',
    'anything. The watcher will buzz your message as an urgent in-app alert.',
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

/** Plain fallback notice the daemon sends itself. */
export function watchFallbackText(f: FiredWatch): string {
  const s = f.session;
  return [
    `🔔 ${s?.title || f.watch.sessionId.slice(0, 8)} ${f.kind === 'done' ? '已完成' : f.kind === 'closed' ? '已关闭' : '需要你处理'}`,
    s?.project ? `项目 ${s.project}` : undefined,
    f.kind === 'needs_you' && s?.attention ? `原因：${s.attention}` : undefined,
    s?.latestReply ? `最新回复：${clip(s.latestReply, 400)}` : undefined,
  ].filter(Boolean).join('\n');
}

/** Message the session sent at/after `sinceMs`, from botmux's per-session
 *  turn-sends log. Prefers the send belonging to `turnId` when it's known. */
export function findSentMessage(dataDir: string, sessionId: string, sinceMs: number, turnId?: string): string | undefined {
  const file = join(dataDir, 'turn-sends', `${sessionId}.jsonl`);
  if (!existsSync(file)) return undefined;
  let fallback: string | undefined;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let row: { sentAtMs?: number; messageId?: string; turnId?: string };
    try { row = JSON.parse(line); } catch { continue; }
    if (!row.messageId || (row.sentAtMs ?? 0) < sinceMs) continue;
    if (turnId && row.turnId === turnId) return row.messageId;
    fallback ??= row.messageId;
  }
  return fallback;
}

export interface WatchDeliveryDeps {
  dataDir: string;
  managerAppId: string;
  ownerOpenId?: string;
  /** POST /api/trigger on the manager daemon; returns the session it landed in. */
  trigger(body: unknown): Promise<{ ok: boolean; sessionId?: string; triggerId?: string; error?: string }>;
  sendOwnerText(openId: string, text: string): Promise<string>;
  urgent(messageId: string, openIds: string[]): Promise<void>;
  sleep(ms: number): Promise<void>;
  now(): number;
  log(message: string): void;
}

/** How long to wait for manager_bot's brief before falling back. */
const BRIEF_WAIT_MS = 5 * 60_000;
const BRIEF_POLL_MS = 5_000;

export async function deliverFiredWatch(registry: Pick<ManagerRegistry, 'setWatchDelivery'>, f: FiredWatch, deps: WatchDeliveryDeps): Promise<string> {
  const owner = deps.ownerOpenId;
  const firedAt = deps.now();
  let outcome: string;
  const trig = await deps.trigger({
    source: { type: 'schedule', connectorId: 'botmux-manager-watch', requestId: f.watch.watchId, receivedAt: new Date(firedAt).toISOString() },
    target: { kind: 'turn', botId: deps.managerAppId, chatId: f.watch.chatId },
    envelope: { format: 'botmux.manager.watch.v1', sourceName: 'manager watcher', trusted: false, rawText: watchBriefInstruction(f) },
    instruction: watchBriefInstruction(f),
    // No idempotencyKey: botmux only honours it for virtual triggers. A watch
    // fires once because markWatchFired is a conditional transition.
  }).catch(err => ({ ok: false, error: err instanceof Error ? err.message : String(err) }) as { ok: boolean; sessionId?: string; triggerId?: string; error?: string });

  let briefId: string | undefined;
  if (trig.ok && trig.sessionId) {
    for (let waited = 0; waited < BRIEF_WAIT_MS && !briefId; waited += BRIEF_POLL_MS) {
      await deps.sleep(BRIEF_POLL_MS);
      briefId = findSentMessage(deps.dataDir, trig.sessionId, firedAt, trig.triggerId);
    }
  }
  if (briefId) {
    outcome = `brief ${briefId}`;
  } else {
    if (!owner) {
      outcome = `no brief (${trig.error ?? 'manager did not answer'}) and no owner to notify`;
      registry.setWatchDelivery(f.watch.watchId, outcome);
      deps.log(`[manager] watch ${f.watch.watchId}: ${outcome}`);
      return outcome;
    }
    briefId = await deps.sendOwnerText(owner, watchFallbackText(f));
    outcome = `fallback ${briefId} (${trig.ok ? 'manager did not answer in time' : trig.error ?? 'trigger failed'})`;
  }
  if (owner) {
    try { await deps.urgent(briefId, [owner]); outcome += ', buzzed'; }
    catch (err) { outcome += `, buzz failed: ${err instanceof Error ? err.message : String(err)}`; }
  } else {
    outcome += ', not buzzed (no owner)';
  }
  registry.setWatchDelivery(f.watch.watchId, outcome);
  deps.log(`[manager] watch ${f.watch.watchId} (${f.kind}): ${outcome}`);
  return outcome;
}

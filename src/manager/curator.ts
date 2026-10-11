// Memory curation + handoff for a ManagerBot session. One read-only agent job
// reads the conversation (only what the user and ManagerBot said; routine and
// tool output already filtered out by code) plus the user's current memory, and
// returns memory edits and a handoff. Host code applies both, for that user only.
import { parseJsonAnswer, type AgentRunner } from './agent-runner.js';
import type { ConvMessage } from './lifecycle.js';
import { MEMORY_TOPICS, type MemoryEntry, type MemoryOp } from './memory.js';

export interface Handoff { summary: string; focus: string; open_items: string[]; commitments: string[]; }
export interface CuratorResult { memory_ops: Array<{ op: 'add' | 'update' | 'delete'; id: string; topic: string; text: string }>; handoff: Handoff; }

export const CURATOR_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['memory_ops', 'handoff'],
  properties: {
    memory_ops: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['op', 'id', 'topic', 'text'],
        properties: {
          op: { type: 'string', enum: ['add', 'update', 'delete'] },
          id: { type: 'string', description: 'existing memory id for update/delete; empty for add' },
          topic: { type: 'string', enum: [...MEMORY_TOPICS] },
          text: { type: 'string' },
        },
      },
    },
    handoff: {
      type: 'object',
      additionalProperties: false,
      required: ['summary', 'focus', 'open_items', 'commitments'],
      properties: {
        summary: { type: 'string' },
        focus: { type: 'string' },
        open_items: { type: 'array', items: { type: 'string' } },
        commitments: { type: 'array', items: { type: 'string' } },
      },
    },
  },
} as const;

/** Conversation text budget for the curator (most recent kept). */
const CONVERSATION_BUDGET = 40_000;

function clip(s: string, max: number): string {
  const t = s.trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

export function formatConversation(conv: ConvMessage[], budget = CONVERSATION_BUDGET, userLabel = 'USER'): string {
  const lines: string[] = [];
  let used = 0;
  for (const m of [...conv].reverse()) {
    const line = `[${new Date(m.at).toISOString().slice(0, 16)}] ${m.role === 'user' ? userLabel : 'MANAGERBOT'}: ${clip(m.text, 3000)}`;
    if (used + line.length > budget) break;
    lines.unshift(line);
    used += line.length;
  }
  return lines.join('\n');
}

export function curatorPrompt(input: { userName: string; memories: MemoryEntry[]; conversation: ConvMessage[]; kind?: 'user' | 'group' }): string {
  const memories = input.memories.length
    ? input.memories.map(m => `- id=${m.memId} topic=${m.topic}: ${m.text}`).join('\n')
    : '(empty)';
  const group = input.kind === 'group';
  const who = group
    ? `ONE group chat: ${input.userName}. Several team members share this chat and its memory; keep group-level knowledge (shared projects, conventions, decisions, the group's preferences) and do not record personal details about individual members`
    : `ONE user: ${input.userName}`;
  return `You maintain the long-term memory of ManagerBot, a personal assistant, for ${who}.
A conversation session just ended. Read it and return (1) edits to this ${group ? 'group' : "user"}'s memory bank and (2) a handoff for the next session.

## What belongs in memory (keep it small and clean)
KEEP only durable knowledge that came up in the conversation itself:
- preferences, including style feedback about how ManagerBot should talk (these are small adjustments on top of ManagerBot's persona/role card; never restate the persona itself)
- stable facts about the user and their work, projects, people, conventions
- decisions the user made, and corrections ("no, it's called X") — update the existing entry instead of adding a new one
- commitments still open (things ManagerBot promised or the user asked to be reminded of); delete them when done
DO NOT KEEP:
- launching, listing, closing or watching coding sessions, or their status/links (that lives in the session registry)
- daily brief / news / paper / repo content (that lives in the news database)
- one-off questions, lookups, tool output, chit-chat, anything already in memory
- guesses: only what the user said or clearly confirmed
Prefer update/delete over add. Each memory is one short sentence (max ~200 chars), written in the user's language. Use an existing id for update/delete and an empty id for add. If nothing is worth remembering, return an empty list.

## Handoff
For the next session, which starts with NO memory of this one: summary (2–4 sentences of what this session was about), focus (what was being worked on at the end, or empty), open_items (unanswered questions / options the user still has to choose), commitments (what ManagerBot promised to do). Keep it short; omit coding-session bookkeeping.

## Current memory bank
${memories}

## Conversation (oldest first)
${formatConversation(input.conversation, undefined, group ? 'MEMBER' : 'USER')}`;
}

export async function curate(run: AgentRunner, input: { cwd: string; userName: string; memories: MemoryEntry[]; conversation: ConvMessage[]; kind?: 'user' | 'group'; engine?: 'codex' | 'claude-code' }): Promise<CuratorResult> {
  const text = await run({ engine: input.engine, cwd: input.cwd, prompt: curatorPrompt(input), schema: CURATOR_SCHEMA as unknown as Record<string, unknown> });
  const result = parseJsonAnswer<CuratorResult>(text);
  if (!result || !Array.isArray(result.memory_ops) || !result.handoff) throw new Error('curator returned malformed output');
  return result;
}

export function toMemoryOps(result: CuratorResult): MemoryOp[] {
  return result.memory_ops.map(o => o.op === 'add'
    ? { op: 'add' as const, topic: o.topic, text: o.text }
    : o.op === 'update'
      ? { op: 'update' as const, id: o.id, text: o.text, topic: o.topic }
      : { op: 'delete' as const, id: o.id });
}

/** Number of last messages carried over verbatim (references like "the second one"). */
export const VERBATIM_TAIL = 6;

export function renderHandoff(h: Handoff, conv: ConvMessage[], endedAt: number): string {
  const tail = conv.slice(-VERBATIM_TAIL)
    .map(m => `> **${m.role === 'user' ? 'User' : 'You'}:** ${clip(m.text, 500).replace(/\n+/g, ' ')}`);
  return [
    `_The previous conversation ended ${new Date(endedAt).toISOString().slice(0, 16).replace('T', ' ')} UTC. This is carried-over context, not a new request._`,
    h.summary ? `\n**Summary:** ${h.summary}` : undefined,
    h.focus ? `**Focus at the end:** ${h.focus}` : undefined,
    h.open_items.length ? `**Still open:**\n${h.open_items.map(i => `- ${i}`).join('\n')}` : undefined,
    h.commitments.length ? `**You promised:**\n${h.commitments.map(i => `- ${i}`).join('\n')}` : undefined,
    tail.length ? `**Last messages (verbatim):**\n${tail.join('\n')}` : undefined,
  ].filter(Boolean).join('\n');
}

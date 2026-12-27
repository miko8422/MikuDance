// Slash commands MikuDance answers itself in ManagerBot chats, before miku-runtime
// or the CLI sees them. Settings land on the chat's profile (a member's DM, or
// a registered group), so they survive conversation rotations.
//
// Who may do what:
//   - everyone: read-only commands (/help /status /model /models /memory);
//   - the profile itself: changes to its own settings — in a DM that is the
//     member; in a group only its notify list (and admins) may change them;
//   - admins (role admin, or the bot owner): team commands and other profiles.
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { CODEX_REASONING_EFFORTS, reasoningEffortsForCliModel } from '../services/codex-reasoning-effort.js';
export const EXECUTOR_CLIS = ['codex', 'claude-code', 'agy'] as const;
export type ExecutorCli = typeof EXECUTOR_CLIS[number];
export function isExecutorCli(cli: string): cli is ExecutorCli {
  return (EXECUTOR_CLIS as readonly string[]).includes(cli);
}
import type { EpochStore } from './lifecycle.js';
import type { MemoryStore } from './memory.js';
import type { ManagerRegistry } from './registry.js';
import { parseHhMm } from './routines.js';
import { DEFAULT_DIGEST, type ManagerUser, type ModelChoice, type UserStore } from './users.js';

export type CommandLevel = 'everyone' | 'owner' | 'admin';

export const MANAGER_COMMANDS: Array<{ name: string; usage: string; desc: string; level: CommandLevel }> = [
  { name: '/help', usage: '/help', desc: '能用的命令', level: 'everyone' },
  { name: '/status', usage: '/status', desc: '当前模型、对话寿命、你的会话', level: 'everyone' },
  { name: '/model', usage: '/model [模型] [强度] | reset', desc: '查看/切换和我聊天用的模型', level: 'owner' },
  { name: '/model', usage: '/model code [codex|claude-code] <模型> [强度] | reset', desc: '编码会话的默认模型', level: 'owner' },
  { name: '/effort', usage: '/effort <low|medium|high…> | reset', desc: '聊天的推理强度', level: 'owner' },
  { name: '/models', usage: '/models', desc: '可选模型列表', level: 'everyone' },
  { name: '/new', usage: '/new', desc: '先存记忆和交接摘要，再开新对话（/clear 同）', level: 'owner' },
  { name: '/memory', usage: '/memory', desc: '我记住的事', level: 'everyone' },
  { name: '/forget', usage: '/forget <id>', desc: '删掉一条记忆', level: 'owner' },
  { name: '/digest', usage: '/digest [on|off|HH:MM]', desc: '每日简报', level: 'owner' },
  { name: '/users', usage: '/users', desc: '所有成员和群', level: 'admin' },
  { name: '/groups', usage: '/groups', desc: '已登记和待登记的群', level: 'admin' },
  { name: '/audit', usage: '/audit [n]', desc: '最近的操作记录', level: 'admin' },
  { name: '/model', usage: '/model for <id> [code [cli]] <模型> [强度] | reset', desc: '替别人设模型', level: 'admin' },
  { name: '/models', usage: '/models allow <a,b,…> | any', desc: '限定成员可选的模型', level: 'admin' },
];

const HANDLED = new Set(['/help', '/status', '/me', '/model', '/effort', '/models', '/new', '/clear', '/memory', '/forget', '/digest', '/users', '/groups', '/audit']);
/** Would let anyone in the chat move the session or change its tools: admins only here. */
const ADMIN_PASSTHROUGH = new Set(['/mcp', '/plugin', '/cd', '/repo']);

export const ALLOWED_MODELS_KEY = 'allowedModels';
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,99}$/;

export interface CatalogModel { slug: string; name: string; listed: boolean; efforts: string[] }

/** Models Codex knows (its own catalog cache); empty when unavailable. */
export function readCodexCatalog(path = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'models_cache.json')): CatalogModel[] {
  try {
    if (!existsSync(path)) return [];
    const raw = JSON.parse(readFileSync(path, 'utf8')) as { models?: Array<Record<string, unknown>> };
    return (raw.models ?? []).filter(m => typeof m.slug === 'string').map(m => ({
      slug: String(m.slug),
      name: typeof m.display_name === 'string' ? m.display_name : String(m.slug),
      listed: m.visibility !== 'hide',
      efforts: Array.isArray(m.supported_reasoning_levels)
        ? m.supported_reasoning_levels.map(l => String((l as { effort?: unknown }).effort ?? '')).filter(Boolean) : [],
    }));
  } catch { return []; }
}

export interface CommandCaller {
  /** The chat's profile (member DM or group). */
  profile: ManagerUser;
  /** The sender's own member profile, when registered. */
  sender?: ManagerUser;
  isAdmin: boolean;
}

export interface CommandDeps {
  users: UserStore;
  memory: MemoryStore;
  epochs: EpochStore;
  registry(): ManagerRegistry;
  catalog(): CatalogModel[];
  /** CLI the ManagerBot conversation runs on. */
  chatCli: string;
  /** The live conversation in this chat, if any. */
  live(): { sessionId: string; busy: boolean; createdAt: number } | undefined;
  /** Restart the live conversation's CLI (keeps its context) so a new model applies. */
  restartLive(): Promise<boolean>;
  /** Make sure the lifecycle tracks the live conversation (so /new can mark it). */
  trackLive(sessionId: string): void;
  refreshFolder(user: ManagerUser): void;
  now(): number;
}

export type CommandOutcome =
  | { kind: 'pass' }
  | { kind: 'reply'; text: string };

/** First token if this is a slash command MikuDance owns (or guards) here. */
export function managerCommandName(text: string): string | undefined {
  const m = text.trim().match(/^(\/[a-z][a-z0-9_-]*)(?:\s|$)/i);
  if (!m) return undefined;
  const cmd = m[1]!.toLowerCase();
  return HANDLED.has(cmd) || ADMIN_PASSTHROUGH.has(cmd) ? cmd : undefined;
}

function canChange(c: CommandCaller): boolean {
  if (c.isAdmin) return true;
  if (c.profile.kind === 'user') return c.sender?.userId === c.profile.userId;
  return !!c.sender && (c.profile.settings.notify ?? []).includes(c.sender.userId);
}

function deniedText(c: CommandCaller): string {
  return c.profile.kind === 'group'
    ? '这个群的设置只有群的提醒名单成员和管理员能改哦。'
    : '这个只有你本人或管理员能改。';
}

function choiceText(choice: ModelChoice | undefined, fallback = '默认'): string {
  if (!choice?.model && !choice?.effort) return fallback;
  return [choice.model ?? '默认模型', choice.effort ? `强度 ${choice.effort}` : ''].filter(Boolean).join(' · ');
}

function allowedModels(deps: CommandDeps): string[] | undefined {
  return deps.users.getSetting<string[]>(ALLOWED_MODELS_KEY);
}

/** Validate a model/effort pick; returns an error text or undefined. */
function checkChoice(cli: string, model: string | undefined, effort: string | undefined, caller: CommandCaller, deps: CommandDeps): string | undefined {
  if (model !== undefined) {
    if (!MODEL_RE.test(model)) return `「${model}」不像一个模型名。`;
    const allowed = allowedModels(deps);
    if (allowed && !caller.isAdmin && !allowed.includes(model)) return `管理员只开放了这些模型：${allowed.join('、')}`;
    if (cli === 'codex') {
      const catalog = deps.catalog();
      if (catalog.length && !catalog.some(m => m.slug === model)) {
        return `Codex 不认识「${model}」。可选：${catalog.filter(m => m.listed).map(m => m.slug).join('、')}`;
      }
    }
  }
  if (effort !== undefined) {
    if (!(CODEX_REASONING_EFFORTS as readonly string[]).includes(effort)) return `强度只能是：${CODEX_REASONING_EFFORTS.join('、')}`;
    const supported = reasoningEffortsForCliModel(cli, model);
    if (!supported.includes(effort as never)) return `${model ?? '默认模型'} 支持的强度：${supported.join('、') || '（不可调）'}`;
  }
  return undefined;
}

function help(c: CommandCaller): string {
  const lines = MANAGER_COMMANDS
    .filter(cmd => cmd.level !== 'admin' || c.isAdmin)
    .map(cmd => `\`${cmd.usage}\` — ${cmd.desc}`);
  const extra = c.isAdmin
    ? '\n\n管理员还可以用 miku-runtime 自带命令（/restart /term /dashboard /cd /repo /mcp …）。'
    : '';
  const note = c.profile.kind === 'group' && !canChange(c) ? '\n\n（这个群的设置只有提醒名单成员能改）' : '';
  return `**命令**\n${lines.join('\n')}${extra}${note}\n\n其他事直接跟我说就好，比如「在 ~/work/x 开个 codex 会话」。`;
}

function status(c: CommandCaller, deps: CommandDeps): string {
  const p = c.profile;
  const models = p.settings.models ?? {};
  const lines = [`**${p.kind === 'group' ? `群 ${p.name}` : p.name}**`];
  lines.push(`聊天模型：${choiceText(models.chat)}`);
  const code = Object.entries(models.code ?? {}).map(([cli, ch]) => `${cli} ${choiceText(ch)}`);
  lines.push(`编码会话：${code.length ? code.join('；') : '默认'}`);
  const live = deps.live();
  if (live) {
    const epoch = deps.epochs.get(live.sessionId);
    const age = Math.round((deps.now() - live.createdAt) / 60_000);
    const due = epoch?.rotateRequested ? '已排队换新' : epoch?.dueAt ? `约 ${Math.max(0, Math.round((epoch.dueAt - deps.now()) / 60_000))} 分钟后空闲即换新` : '还没开始计时';
    lines.push(`当前对话：${age} 分钟${live.busy ? '（正在回答）' : ''}，${due}`);
  } else {
    lines.push('当前对话：无（下一条消息会开新的）');
  }
  const sessions = deps.registry().list({ owner: p.userId, alive: true });
  lines.push(`运行中的编码会话：${sessions.length}`);
  for (const s of sessions.slice(0, 8)) lines.push(`· ${s.sessionId.slice(0, 8)} ${s.runtime ?? ''} ${(s.title || s.originalTask || '').replace(/\s+/g, ' ').slice(0, 50)}`);
  return lines.join('\n');
}

function modelsList(c: CommandCaller, deps: CommandDeps): string {
  const allowed = allowedModels(deps);
  const listed = deps.catalog().filter(m => m.listed);
  const lines = ['**可选模型**（Codex）'];
  if (listed.length) for (const m of listed) {
    const ok = !allowed || allowed.includes(m.slug);
    lines.push(`· \`${m.slug}\`${ok ? '' : '（未开放）'}${m.efforts.length ? ` — ${m.efforts.join('/')}` : ''}`);
  } else lines.push('（读不到 Codex 的模型目录，直接写模型名也行）');
  if (allowed) lines.push(`\n管理员限定：${allowed.join('、')}`);
  if (c.isAdmin) lines.push('\n`/models allow a,b` 限定成员可选；`/models allow any` 取消限定');
  return lines.join('\n');
}

async function applyChat(target: ManagerUser, next: ModelChoice | undefined, deps: CommandDeps, selfChat: boolean): Promise<string> {
  const models = { ...(target.settings.models ?? {}) };
  if (next && (next.model || next.effort)) models.chat = next; else delete models.chat;
  const updated = deps.users.update(target.userId, { settings: { ...target.settings, models } });
  const shown = `聊天模型：${choiceText(updated.settings.models?.chat)}`;
  if (!selfChat) return `已更新 ${target.userId} 的${shown}，下次对话生效。`;
  const live = deps.live();
  if (!live) return `好～${shown}，下一条消息起生效。`;
  if (live.busy) return `好～${shown}。我正在回答，这轮结束后发 /new 换新对话就会用上。`;
  const restarted = await deps.restartLive().catch(() => false);
  const effortNote = next?.effort ? '（强度从下一段对话起生效，想马上用就发 /new）' : '';
  return restarted
    ? `好～${shown}，已经切过去了，上下文还在${effortNote}。`
    : `好～${shown}，下一段对话起生效（发 /new 可以马上换）。`;
}

function applyCode(target: ManagerUser, cli: string, next: ModelChoice | undefined, deps: CommandDeps): string {
  const code = { ...(target.settings.models?.code ?? {}) };
  if (next && (next.model || next.effort)) code[cli] = next; else delete code[cli];
  const models: NonNullable<ManagerUser['settings']['models']> = { ...(target.settings.models ?? {}), code };
  if (!Object.keys(code).length) delete models.code;
  const updated = deps.users.update(target.userId, { settings: { ...target.settings, models } });
  return `${target.userId} 以后新开的 ${cli} 编码会话：${choiceText(updated.settings.models?.code?.[cli])}（已经在跑的不变）。`;
}

/** `/model …` arguments after an optional `for <id>`. */
async function modelCommand(args: string[], c: CommandCaller, deps: CommandDeps, effortOnly: boolean): Promise<string> {
  let target = c.profile;
  let selfChat = true;
  if (args[0] === 'for') {
    if (!c.isAdmin) return '替别人设模型只有管理员可以。';
    const t = args[1] ? deps.users.get(args[1]) : undefined;
    if (!t) return `找不到成员「${args[1] ?? ''}」。`;
    target = t; selfChat = t.userId === c.profile.userId; args = args.slice(2);
  }
  if (!effortOnly && args.length === 0) {
    const m = target.settings.models ?? {};
    const code = Object.entries(m.code ?? {}).map(([cli, ch]) => `${cli} ${choiceText(ch)}`);
    return [`聊天模型：${choiceText(m.chat)}`, `编码会话：${code.length ? code.join('；') : '默认'}`,
      '', '换模型：`/model <模型> [强度]`；编码会话：`/model code <模型>`；可选列表：/models'].join('\n');
  }
  if (!canChange(c) && target === c.profile) return deniedText(c);

  let scope: 'chat' | 'code' = 'chat';
  let cli = deps.chatCli;
  if (!effortOnly && args[0] === 'code') {
    scope = 'code'; args = args.slice(1);
    cli = args[0] && isExecutorCli(args[0]) ? args.shift()! : (target.settings.defaultCli && isExecutorCli(target.settings.defaultCli) ? target.settings.defaultCli : 'codex');
    if (args.length === 0) return `${cli} 编码会话：${choiceText(target.settings.models?.code?.[cli])}`;
  }
  const current = scope === 'chat' ? target.settings.models?.chat : target.settings.models?.code?.[cli];
  let next: ModelChoice | undefined;
  if (args[0] === 'reset') next = undefined;
  else if (effortOnly) {
    if (!args[0]) return `聊天强度：${current?.effort ?? '默认'}`;
    next = { ...current, effort: args[0] };
  } else {
    next = { model: args[0], ...(args[1] ? { effort: args[1] } : {}) };
  }
  if (next) {
    const err = checkChoice(cli, next.model, next.effort, c, deps);
    if (err) return err;
  }
  if (scope === 'code') {
    if (!(EXECUTOR_CLIS as readonly string[]).includes(cli)) return `不支持的 CLI：${cli}`;
    return applyCode(target, cli, next, deps);
  }
  return applyChat(target, next, deps, selfChat);
}

function newConversation(c: CommandCaller, deps: CommandDeps): string {
  if (!canChange(c)) return deniedText(c);
  const live = deps.live();
  if (!live) return '现在没有进行中的对话，下一条消息就是新的～';
  deps.trackLive(live.sessionId);
  if (!deps.epochs.requestRotation(live.sessionId, deps.now())) return '这段对话已经在收尾了，稍等一下～';
  return live.busy
    ? '收到～等我答完这轮，就把要记的存好、写好交接，然后换新对话，好了会告诉你。'
    : '收到～我先把要记的存好、写好交接，一分钟内换新对话，好了会告诉你。';
}

function memoryList(c: CommandCaller, deps: CommandDeps): string {
  const items = deps.memory.list(c.profile.userId);
  if (!items.length) return '还没有记住什么。';
  return ['**我记住的事**', ...items.map(m => `· \`${m.memId}\` [${m.topic}] ${m.text}`), '', '删掉：`/forget <id>`'].join('\n');
}

function forget(args: string[], c: CommandCaller, deps: CommandDeps): string {
  if (!canChange(c)) return deniedText(c);
  if (!args[0]) return '用法：/forget <id>（id 在 /memory 里）';
  const removed = deps.memory.delete(c.profile.userId, args[0]);
  if (!removed) return `没有 id 为 ${args[0]} 的记忆。`;
  deps.refreshFolder(deps.users.get(c.profile.userId)!);
  return '忘掉了。';
}

function digest(args: string[], c: CommandCaller, deps: CommandDeps): string {
  const current = c.profile.settings.digest ?? DEFAULT_DIGEST;
  const show = (d: typeof current) => `每日简报：${d.enabled ? `开，${d.time}` : '关'}（${d.blocks.join('、')}）`;
  if (!args[0]) return show(current);
  if (!canChange(c)) return deniedText(c);
  let next = { ...current };
  if (args[0] === 'on') next.enabled = true;
  else if (args[0] === 'off') next.enabled = false;
  else {
    try { parseHhMm(args[0]); } catch { return '用法：/digest on | off | 09:00'; }
    next = { ...next, enabled: true, time: args[0] };
  }
  deps.users.update(c.profile.userId, { settings: { ...c.profile.settings, digest: next } });
  return `好～${show(next)}`;
}

function usersList(deps: CommandDeps): string {
  const all = deps.users.list();
  if (!all.length) return '还没有成员。';
  return all.map(u => `· ${u.kind === 'group' ? '群' : u.role === 'admin' ? '管理员' : '成员'} \`${u.userId}\` ${u.name}${u.status === 'suspended' ? '（停用）' : ''}${u.kind === 'user' && !u.openId && !u.unionId ? '（还没私聊过）' : ''}`).join('\n');
}

function groupsList(deps: CommandDeps): string {
  const groups = deps.users.list().filter(u => u.kind === 'group');
  const pending = deps.users.pendingChats();
  const lines = ['**已登记的群**', ...(groups.length ? groups.map(g => `· \`${g.userId}\` ${g.name}  提醒：${(g.settings.notify ?? []).join('、') || '无'}`) : ['（无）'])];
  if (pending.length) {
    lines.push('', '**待登记**（在主机上运行 `miku-runtime manager groups add <id> --chat <chat>`）');
    for (const p of pending) lines.push(`· ${p.name ?? '(未命名)'} \`${p.chatId}\``);
  }
  return lines.join('\n');
}

function auditList(args: string[], deps: CommandDeps): string {
  const limit = Math.min(50, Math.max(1, Number(args[0]) || 15));
  const rows = deps.registry().auditLog({ limit });
  if (!rows.length) return '还没有操作记录。';
  return rows.map(r => `· ${new Date(r.at).toLocaleString('zh-CN', { hour12: false })} ${r.actor} ${r.action}${r.target ? ` ${r.target}` : ''}${r.ok ? '' : ' ✗'}`).join('\n');
}

function modelsCommand(args: string[], c: CommandCaller, deps: CommandDeps): string {
  if (args[0] !== 'allow') return modelsList(c, deps);
  if (!c.isAdmin) return '只有管理员能限定模型。';
  const list = args.slice(1).join(' ').split(/[\s,，、]+/).filter(Boolean);
  if (!list.length) return '用法：/models allow a,b,c 或 /models allow any';
  if (list.length === 1 && list[0] === 'any') {
    deps.users.setSetting(ALLOWED_MODELS_KEY, undefined);
    return '好～成员可以选任何模型了。';
  }
  const bad = list.find(m => !MODEL_RE.test(m));
  if (bad) return `「${bad}」不像一个模型名。`;
  deps.users.setSetting(ALLOWED_MODELS_KEY, list);
  return `好～成员只能选：${list.join('、')}（已经设好的不受影响，下次改时才会检查）。`;
}

export async function handleManagerCommand(text: string, c: CommandCaller, deps: CommandDeps): Promise<CommandOutcome> {
  const cmd = managerCommandName(text);
  if (!cmd) return { kind: 'pass' };
  const args = text.trim().split(/\s+/).slice(1);
  const reply = (t: string): CommandOutcome => ({ kind: 'reply', text: t });
  if (ADMIN_PASSTHROUGH.has(cmd)) {
    return c.isAdmin ? { kind: 'pass' } : reply(`${cmd} 在这里只有管理员能用。`);
  }
  switch (cmd) {
    case '/help': return reply(help(c));
    case '/status':
    case '/me': return reply(status(c, deps));
    case '/model': return reply(await modelCommand(args, c, deps, false));
    case '/effort': return reply(await modelCommand(args, c, deps, true));
    case '/models': return reply(modelsCommand(args, c, deps));
    case '/new':
    case '/clear': return reply(newConversation(c, deps));
    case '/memory': return reply(memoryList(c, deps));
    case '/forget': return reply(forget(args, c, deps));
    case '/digest': return reply(digest(args, c, deps));
    case '/users': return reply(c.isAdmin ? usersList(deps) : '这个只有管理员能看。');
    case '/groups': return reply(c.isAdmin ? groupsList(deps) : '这个只有管理员能看。');
    case '/audit': return reply(c.isAdmin ? auditList(args, deps) : '这个只有管理员能看。');
    default: return { kind: 'pass' };
  }
}

/** Chat model preference for the session-model hook. */
export function chatModelFor(user: ManagerUser | undefined): ModelChoice | undefined {
  return user?.settings.models?.chat;
}

/** Default coding-session model for a launch that didn't name one. */
export function codeModelFor(user: ManagerUser | undefined, cli: string): ModelChoice | undefined {
  return user?.settings.models?.code?.[cli];
}

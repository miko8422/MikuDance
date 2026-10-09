// ManagerBot front door for direct messages: only registered team members get a
// session. Their DM chat is bound to their own ManagerBot folder (botmux's
// per-chat working-dir binding) before the session spawns, so each user's
// session runs with their own instructions, memory and handoff.
import type { ManagerUser, UserStore } from './users.js';

export interface IngressSender { unionId?: string; openId?: string; }

export interface IngressDeps {
  users: UserStore;
  /** contact (email / phone / on_ / ou_) → open_id under the manager app. */
  resolveContacts(contacts: string[]): Promise<Map<string, string>>;
  /** Folder the chat is currently bound to, if any. */
  currentBinding(chatId: string): string | undefined;
  bindChat(chatId: string, folder: string): Promise<void>;
  /** Write the user's folder (instructions, memory, persona); returns its path. */
  prepareFolder(user: ManagerUser): string;
  notify(text: string): Promise<void>;
  now(): number;
}

export type IngressResult =
  | { allowed: true; user: ManagerUser; folder: string }
  | { allowed: false; reason: 'unregistered' | 'suspended' };

const lastNotice = new Map<string, number>();
const NOTICE_EVERY_MS = 60 * 60_000;

export const UNREGISTERED_TEXT = '你好～这个机器人目前只为已登记的团队成员服务。请联系管理员把你加入（botmux manager users add）。';
export const SUSPENDED_TEXT = '你的账号目前已被暂停使用，如有疑问请联系管理员。';

async function findUser(sender: IngressSender, deps: IngressDeps): Promise<ManagerUser | undefined> {
  const direct = deps.users.matchSender(sender);
  if (direct) return direct;
  // Users added by email / phone: resolve their open_id under this app once.
  const pending = deps.users.unresolved().filter(u => !u.contact.startsWith('on_') && !u.contact.startsWith('ou_'));
  if (!pending.length || !sender.openId) return undefined;
  let map: Map<string, string>;
  try { map = await deps.resolveContacts(pending.map(u => u.contact)); } catch { return undefined; }
  const hit = pending.find(u => map.get(u.contact) === sender.openId);
  return hit ? deps.users.bindIdentity(hit.userId, { openId: sender.openId, unionId: sender.unionId }) : undefined;
}

export async function managerIngress(sender: IngressSender, chatId: string, deps: IngressDeps): Promise<IngressResult> {
  const user = await findUser(sender, deps);
  const throttle = async (text: string) => {
    const last = lastNotice.get(chatId);
    if (last !== undefined && deps.now() - last < NOTICE_EVERY_MS) return;
    lastNotice.set(chatId, deps.now());
    await deps.notify(text).catch(() => {});
  };
  if (!user) { await throttle(UNREGISTERED_TEXT); return { allowed: false, reason: 'unregistered' }; }
  if (user.status !== 'active') { await throttle(SUSPENDED_TEXT); return { allowed: false, reason: 'suspended' }; }
  const bound = deps.users.bindIdentity(user.userId, { unionId: sender.unionId, openId: sender.openId, dmChatId: chatId });
  const folder = deps.prepareFolder(bound);
  if (deps.currentBinding(chatId) !== folder) await deps.bindChat(chatId, folder);
  return { allowed: true, user: bound, folder };
}

/** Test hook. */
export function __resetIngressNotices(): void { lastNotice.clear(); }

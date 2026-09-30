import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FEISHU_REACTION_EMOJI, REACTION_MOODS, resolveReactionEmoji } from '../src/im/lark/reaction-emoji.js';
import { installRoleCards } from '../src/manager/cli.js';
import { readRoleProfileEntry, writeRoleProfileEntry } from '../src/services/role-profile-store.js';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe('reaction emoji', () => {
  it('resolves any casing to the exact Feishu type and rejects unknowns', () => {
    expect(resolveReactionEmoji('thumbsup')).toBe('THUMBSUP');
    expect(resolveReactionEmoji(' beamingface ')).toBe('BeamingFace');
    expect(resolveReactionEmoji('smiley')).toBeUndefined();
  });
  it('only suggests moods that exist in the Feishu list', () => {
    const all = new Set<string>(FEISHU_REACTION_EMOJI);
    for (const m of REACTION_MOODS) for (const e of m.emoji) expect(all.has(e)).toBe(true);
  });
});

describe('manager role cards', () => {
  it('installs cards as profiles, maps non-ASCII names via existing profiles, and sets the bot role', () => {
    const root = mkdtempSync(join(tmpdir(), 'mgr-roles-')); dirs.push(root);
    const data = join(root, 'data'); const cards = join(root, 'cards');
    mkdirSync(cards, { recursive: true });
    writeFileSync(join(cards, 'default.md'), 'You are NeroBot.');
    writeFileSync(join(cards, '夏目.txt'), '你是四季夏目。');
    writeFileSync(join(cards, '无名.txt'), '新角色');
    writeRoleProfileEntry(data, 'natsume', 'cli_old', '你是四季夏目。');
    const r = installRoleCards(data, 'cli_mgr', cards, 'natsume');
    expect(r.installed.sort()).toEqual(['default', 'natsume']);
    expect(r.skipped).toHaveLength(1);
    expect(readRoleProfileEntry(data, 'natsume', 'cli_mgr')).toContain('四季夏目');
    expect(readFileSync(join(data, 'team-roles', 'cli_mgr.md'), 'utf8')).toContain('四季夏目');
    expect(() => installRoleCards(data, 'cli_mgr', cards, 'nope')).toThrow(/not one of/);
  });
});

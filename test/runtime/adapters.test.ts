import { describe, expect, it } from 'vitest';
import { LarkRuntimeAdapter, RuntimeHttpClient } from '../../src/runtime/index.js';

describe('Runtime API and Lark adapters', () => {
  it('normalizes a Lark message without importing daemon or bot registry state', () => {
    const adapter = new LarkRuntimeAdapter(new RuntimeHttpClient({ fetchImpl: async () => new Response('{}') }));
    expect(adapter.normalize({
      header: { event_id: 'evt-1' },
      event: {
        message: { message_id: 'om-1', chat_id: 'oc-1', chat_type: 'group', content: JSON.stringify({ text: 'hello' }) },
        sender: { sender_id: { open_id: 'ou-1' } },
      },
    })).toMatchObject({ source: 'lark', conversationId: 'oc-1', actorId: 'ou-1', text: 'hello' });
  });

  it('sends Manager input through the Runtime API client', async () => {
    const calls: Array<{ path: string; init?: RequestInit }> = [];
    const client = new RuntimeHttpClient({
      baseUrl: 'http://runtime.test',
      fetchImpl: async (url, init) => {
        calls.push({ path: String(url), init });
        return new Response(JSON.stringify({ managerSessionId: 'manager-1', wake: { id: 'wake-1' } }), { status: 202 });
      },
    });
    const result = await client.input({ source: 'fish_audio', conversationId: 'c', actorId: 'u', structuredIntent: { goal: 'x' } });
    expect(result.managerSessionId).toBe('manager-1');
    expect(calls[0]?.path).toBe('http://runtime.test/api/runtime/manager/input');
    expect(String(calls[0]?.init?.body)).toContain('fish_audio');
  });
});

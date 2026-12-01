import type { APIUser, GatewayDispatchPayload } from 'discord-api-types/v10';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { createRunner } from '../src/commands/runner.ts';
import type { CommandEnv } from '../src/env.ts';
import { ChannelCache } from '../src/gateway/channel-cache.ts';
import { handleEvent, type EventContext } from '../src/gateway/events.ts';
import { createUsage, type Usage } from '../src/usage.ts';
import { fakeOpenAI, textResponse } from './fixtures/openai.ts';
import { sqlStorage } from './fixtures/sql.ts';

const BOT_ID = '100';
const token = 'bot-token';
const env = {} as CommandEnv;
const bot = { id: BOT_ID, username: 'wasabibot', global_name: 'WasabiBot' } as APIUser;
const kyle = { id: '200', username: 'kyle', global_name: 'Kyle' } as APIUser;
const sam = { id: '300', username: 'sam', global_name: null } as APIUser;
const now = Date.UTC(2026, 10, 2, 12);

const fetchMock = vi.fn<typeof fetch>();
let sql: SqlStorage;
let channelCache: ChannelCache;
let context: EventContext;
let usage: Usage;
let openai: ReturnType<typeof fakeOpenAI>;
let historyFor: (path: string) => Promise<Response>;
let nextReplyId: number;

function calls(path: string) {
  return fetchMock.mock.calls.filter(([url]) => String(url).includes(path));
}

function requests() {
  return openai.calls
    .filter((call) => call.operation === 'respond')
    .map((call) => (call.body as { input: { role?: string; content?: string }[] }).input);
}

function message(id: string, content: string, author: APIUser = sam, channelId = '42') {
  return {
    id,
    channel_id: channelId,
    guild_id: '1',
    author,
    content,
    mentions: [],
    attachments: [],
  };
}

function mention(id: string, content = 'what should we play?', channelId = '42') {
  return { ...message(id, `<@${BOT_ID}> ${content}`, kyle, channelId), mentions: [bot] };
}

function historyReads(channelId: string) {
  return calls(`/channels/${channelId}/messages?`).length;
}

function deliver(t: string, d: object) {
  const packet = { op: 0, s: 1, t, d } as unknown as GatewayDispatchPayload;
  return handleEvent(packet, context);
}

function postedReply(path: string, init: RequestInit) {
  const payload = JSON.parse(
    init.body instanceof FormData
      ? (init.body.get('payload_json') as string)
      : (init.body as string),
  );
  return {
    id: String(nextReplyId++),
    channel_id: path.split('/').at(-2),
    author: bot,
    content: payload.content,
    mentions: [],
    attachments: [],
  };
}

function historyMessages(...messages: object[]) {
  return async () => Response.json(messages);
}

beforeEach(() => {
  fetchMock.mockReset();
  sql = sqlStorage();
  channelCache = new ChannelCache();
  nextReplyId = 10;
  historyFor = async () => Response.json([]);
  fetchMock.mockImplementation(async (url, init) => {
    const path = String(url);
    if (path.endsWith('/typing')) return new Response(null, { status: 204 });
    if (path.includes('/messages?')) return historyFor(path);
    if (init?.method === 'POST') return Response.json(postedReply(path, init));
    return Response.json({ id: 'reply' });
  });
  vi.stubGlobal('fetch', fetchMock);
  openai = fakeOpenAI({ respond: () => textResponse('Halo!') });
  usage = createUsage(sql, openai, () => now);
  context = {
    bot,
    token,
    env,
    sql,
    usage,
    runner: createRunner(env, usage),
    channelCache,
  };
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('a channel the Gateway has cached', () => {
  it('shows a message created after the first reply on the next turn', async () => {
    await deliver('MESSAGE_CREATE', mention('9'));
    await deliver('MESSAGE_CREATE', message('15', 'live note'));
    await deliver('MESSAGE_CREATE', mention('20', 'and tacos?'));

    expect(calls('/messages?')).toHaveLength(1);
    expect(requests()[1]).toEqual([
      { role: 'user', content: 'Kyle: @WasabiBot what should we play?' },
      { role: 'assistant', content: 'Halo!' },
      { role: 'user', content: 'sam: live note' },
      { role: 'user', content: 'Kyle: @WasabiBot and tacos?' },
    ]);
  });

  it('does not cache a channel that no Chat Reply has read', async () => {
    await deliver('MESSAGE_CREATE', message('5', 'said before anyone asked'));
    await deliver('MESSAGE_CREATE', mention('9'));

    expect(calls('/messages?')).toHaveLength(1);
    expect(requests()[0]).toEqual([
      { role: 'user', content: 'Kyle: @WasabiBot what should we play?' },
    ]);
  });

  it('shows an edited message with its new text', async () => {
    historyFor = historyMessages(message('3', 'old text'));
    await deliver('MESSAGE_CREATE', mention('9'));
    await deliver('MESSAGE_UPDATE', { id: '3', channel_id: '42', content: 'new text' });
    await deliver('MESSAGE_CREATE', mention('20', 'and tacos?'));

    expect(requests()[1]![0]).toEqual({ role: 'user', content: 'sam: new text' });
  });

  it('drops a deleted message from the next turn', async () => {
    historyFor = historyMessages(message('3', 'gone soon'), message('2', 'stays'));
    await deliver('MESSAGE_CREATE', mention('9'));
    await deliver('MESSAGE_DELETE', { id: '3', channel_id: '42' });
    await deliver('MESSAGE_CREATE', mention('20', 'and tacos?'));

    expect(requests()[1]).toEqual([
      { role: 'user', content: 'sam: stays' },
      { role: 'user', content: 'Kyle: @WasabiBot what should we play?' },
      { role: 'assistant', content: 'Halo!' },
      { role: 'user', content: 'Kyle: @WasabiBot and tacos?' },
    ]);
  });

  it('drops every message in a bulk delete from the next turn', async () => {
    historyFor = historyMessages(message('3', 'gone'), message('2', 'stays'), message('1', 'gone'));
    await deliver('MESSAGE_CREATE', mention('9'));
    await deliver('MESSAGE_DELETE_BULK', { ids: ['1', '3'], channel_id: '42' });
    await deliver('MESSAGE_CREATE', mention('20', 'and tacos?'));

    expect(requests()[1]![0]).toEqual({ role: 'user', content: 'sam: stays' });
    expect(requests()[1]).toHaveLength(4);
  });

  it('shows Wasabi’s own reply once when its Gateway echo arrives', async () => {
    await deliver('MESSAGE_CREATE', mention('9'));
    await deliver('MESSAGE_CREATE', message('10', 'Halo!', bot));
    await deliver('MESSAGE_CREATE', mention('20', 'and tacos?'));

    expect(requests()[1]).toEqual([
      { role: 'user', content: 'Kyle: @WasabiBot what should we play?' },
      { role: 'assistant', content: 'Halo!' },
      { role: 'user', content: 'Kyle: @WasabiBot and tacos?' },
    ]);
  });

  it('merges a message that arrives during the first history read, in order', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    historyFor = async () => {
      await gate;
      return Response.json([message('3', 'earlier')]);
    };

    const first = deliver('MESSAGE_CREATE', mention('9'));
    await vi.waitFor(() => expect(calls('/messages?')).toHaveLength(1));
    await deliver('MESSAGE_CREATE', message('12', 'late note'));
    release();
    await first;
    await deliver('MESSAGE_CREATE', mention('20', 'and tacos?'));

    expect(requests()[1]).toEqual([
      { role: 'user', content: 'sam: earlier' },
      { role: 'user', content: 'Kyle: @WasabiBot what should we play?' },
      { role: 'assistant', content: 'Halo!' },
      { role: 'user', content: 'sam: late note' },
      { role: 'user', content: 'Kyle: @WasabiBot and tacos?' },
    ]);
  });

  it('keeps a message once when the history read and the Gateway both include it', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    historyFor = async () => {
      await gate;
      return Response.json([message('12', 'late note'), message('3', 'earlier')]);
    };

    const first = deliver('MESSAGE_CREATE', mention('9'));
    await vi.waitFor(() => expect(calls('/messages?')).toHaveLength(1));
    await deliver('MESSAGE_CREATE', message('12', 'late note'));
    release();
    await first;
    await deliver('MESSAGE_CREATE', mention('20', 'and tacos?'));

    expect(requests()[1]!.filter((item) => item.content === 'sam: late note')).toHaveLength(1);
  });

  it('reads the history once when two Chat Replies arrive together in a cold channel', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    historyFor = async () => {
      await gate;
      return Response.json([message('3', 'earlier')]);
    };

    const first = deliver('MESSAGE_CREATE', mention('9'));
    const second = deliver('MESSAGE_CREATE', mention('20', 'and tacos?'));
    release();
    await Promise.all([first, second]);

    expect(calls('/messages?')).toHaveLength(1);
  });

  it('reads the history again after the Gateway reports Ready', async () => {
    await deliver('MESSAGE_CREATE', mention('9'));
    await deliver('READY', {});
    await deliver('MESSAGE_CREATE', mention('20', 'and tacos?'));

    expect(calls('/messages?')).toHaveLength(2);
  });

  it('forgets the least recently used channel once fifty are cached', async () => {
    for (let channel = 1; channel <= 50; channel++) {
      await deliver('MESSAGE_CREATE', mention(String(1000 + channel), 'hi', String(channel)));
    }
    await deliver('MESSAGE_CREATE', mention('2000', 'hi', '1'));
    await deliver('MESSAGE_CREATE', mention('2001', 'hi', '51'));
    await deliver('MESSAGE_CREATE', mention('2002', 'hi', '2'));

    expect(historyReads('1')).toBe(1);
    expect(historyReads('51')).toBe(1);
    expect(historyReads('2')).toBe(2);
  });

  it('counts a live message as use, so a busy channel outlasts a quiet one', async () => {
    for (let channel = 1; channel <= 50; channel++) {
      await deliver('MESSAGE_CREATE', mention(String(1000 + channel), 'hi', String(channel)));
    }
    await deliver('MESSAGE_CREATE', message('1500', 'chatter', sam, '1'));
    await deliver('MESSAGE_CREATE', mention('2001', 'hi', '51'));
    await deliver('MESSAGE_CREATE', mention('2002', 'hi', '2'));

    expect(historyReads('1')).toBe(1);
    expect(historyReads('2')).toBe(2);
  });

  it('keeps a message that arrives during a read that fifty other channels outlast', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    historyFor = async (path) => {
      if (!path.includes('/channels/1/')) return Response.json([]);
      await gate;
      return Response.json([message('3', 'earlier', sam, '1')]);
    };

    const first = deliver('MESSAGE_CREATE', mention('9', 'hi', '1'));
    await vi.waitFor(() => expect(historyReads('1')).toBe(1));
    for (let channel = 2; channel <= 51; channel++) {
      await deliver('MESSAGE_CREATE', mention(String(1000 + channel), 'hi', String(channel)));
    }
    await deliver('MESSAGE_CREATE', message('12', 'late note', sam, '1'));
    release();
    await first;
    await deliver('MESSAGE_CREATE', mention('200', 'and tacos?', '1'));

    expect(historyReads('1')).toBe(1);
    expect(requests().at(-1)).toContainEqual({ role: 'user', content: 'sam: late note' });
  });

  it('does not keep a channel whose history could not be read', async () => {
    historyFor = async () => new Response('Missing Access', { status: 403 });
    await deliver('MESSAGE_CREATE', mention('9'));
    historyFor = async () => Response.json([message('3', 'earlier')]);
    await deliver('MESSAGE_CREATE', mention('20', 'and tacos?'));

    expect(calls('/messages?')).toHaveLength(2);
    expect(requests()[1]![0]).toEqual({ role: 'user', content: 'sam: earlier' });
  });
});

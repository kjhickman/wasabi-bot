import {
  GatewayDispatchEvents,
  type APIMessage,
  type APIUser,
  type GatewayDispatchPayload,
} from 'discord-api-types/v10';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { Histories, type ReadMessages } from '../src/chat/history.ts';

const bot = { id: '100', username: 'wasabibot' } as APIUser;
const kyle = { id: '200', username: 'kyle' } as APIUser;
const sam = { id: '300', username: 'sam' } as APIUser;

let discord: Map<string, APIMessage[]>;
let reads: string[];
let readChannel: ReadMessages;
let histories: Histories;

function message(
  id: number,
  { channelId = '42', author = sam, content = `message ${id}`, attachments = [] as object[] } = {},
) {
  return {
    id: String(id),
    channel_id: channelId,
    author,
    content,
    mentions: [],
    attachments,
  } as unknown as APIMessage;
}

function messages(from: number, to: number) {
  return Array.from({ length: to - from + 1 }, (_, i) => message(from + i));
}

function deliver(t: GatewayDispatchEvents, d: object) {
  histories.apply({ op: 0, s: 1, t, d } as unknown as GatewayDispatchPayload);
}

function hear(said: APIMessage) {
  deliver(GatewayDispatchEvents.MessageCreate, said);
}

function ask(id: number, channelId = '42') {
  const trigger = message(id, { channelId, author: kyle });
  hear(trigger);
  return histories.of(trigger);
}

function ids(history: APIMessage[]) {
  return history.map((said) => said.id);
}

function readsOf(channelId: string) {
  return reads.filter((read) => read === channelId).length;
}

function holdRead(channelId: string) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const answer = readChannel;
  readChannel = async (id, limit, signal) => {
    if (id === channelId) await gate;
    return answer(id, limit, signal);
  };
  return release;
}

beforeEach(() => {
  discord = new Map();
  reads = [];
  readChannel = async (channelId, limit) =>
    (discord.get(channelId) ?? []).slice(-limit).toReversed();
  histories = new Histories((channelId, limit, signal) => {
    reads.push(channelId);
    return readChannel(channelId, limit, signal);
  });
});

describe('reading a channel', () => {
  it('reads a channel once, then reuses it on the next ask', async () => {
    discord.set('42', [message(3)]);

    await ask(9);
    const history = await ask(20);

    expect(readsOf('42')).toBe(1);
    expect(ids(history)).toEqual(['3', '9', '20']);
  });

  it('merges a message said during the first read, in order', async () => {
    discord.set('42', [message(3)]);
    const release = holdRead('42');

    const first = ask(9);
    await vi.waitFor(() => expect(readsOf('42')).toBe(1));
    hear(message(12));
    release();
    await first;
    const history = await ask(20);

    expect(ids(history)).toEqual(['3', '9', '12', '20']);
  });

  it('keeps a message once when the read and the Gateway both include it', async () => {
    discord.set('42', [message(3), message(12)]);
    const release = holdRead('42');

    const first = ask(9);
    await vi.waitFor(() => expect(readsOf('42')).toBe(1));
    hear(message(12));
    release();
    await first;
    const history = await ask(20);

    expect(ids(history)).toEqual(['3', '9', '12', '20']);
  });

  it('reads once when two asks arrive together in a cold channel', async () => {
    discord.set('42', [message(3)]);
    const release = holdRead('42');

    const first = ask(9);
    const second = ask(20);
    release();
    await first;

    expect(ids(await second)).toEqual(['3', '9', '20']);
    expect(readsOf('42')).toBe(1);
  });

  it('answers with just the trigger when Discord refuses the read, and reads again next time', async () => {
    discord.set('42', [message(3)]);
    const answer = readChannel;
    readChannel = async () => undefined;

    const refused = await ask(9);
    readChannel = answer;
    const history = await ask(20);

    expect(ids(refused)).toEqual(['9']);
    expect(readsOf('42')).toBe(2);
    expect(ids(history)).toEqual(['3', '20']);
  });

  it('passes a failed read’s error to the asker, and reads again next time', async () => {
    const answer = readChannel;
    readChannel = async () => {
      throw new TypeError('Network connection lost');
    };

    await expect(ask(9)).rejects.toThrow('Network connection lost');
    readChannel = answer;
    await ask(20);

    expect(readsOf('42')).toBe(2);
  });

  it('gives up the read when the ask is aborted', async () => {
    readChannel = (_, __, signal) =>
      new Promise((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason)));
    const deadline = new AbortController();
    const trigger = message(9, { author: kyle });

    const asked = histories.of(trigger, deadline.signal);
    deadline.abort(new Error('Chat Reply ran out of time'));

    await expect(asked).rejects.toThrow('Chat Reply ran out of time');
  });
});

describe('a channel it has read', () => {
  it('shows a message said after the first ask on the next one', async () => {
    await ask(9);
    hear(message(15));
    const history = await ask(20);

    expect(ids(history)).toEqual(['9', '15', '20']);
  });

  it('does not keep a channel that no ask has read', async () => {
    hear(message(5));
    const history = await ask(9);

    expect(readsOf('42')).toBe(1);
    expect(ids(history)).toEqual(['9']);
  });

  it('shows an edited message with its new text', async () => {
    discord.set('42', [message(3, { content: 'old text' })]);
    await ask(9);
    deliver(GatewayDispatchEvents.MessageUpdate, {
      id: '3',
      channel_id: '42',
      content: 'new text',
    });
    const history = await ask(20);

    expect(history[0]).toMatchObject({ id: '3', content: 'new text', author: sam });
  });

  it('drops a deleted message from the next ask', async () => {
    discord.set('42', [message(2), message(3)]);
    await ask(9);
    deliver(GatewayDispatchEvents.MessageDelete, { id: '3', channel_id: '42' });
    const history = await ask(20);

    expect(ids(history)).toEqual(['2', '9', '20']);
  });

  it('drops every message in a bulk delete from the next ask', async () => {
    discord.set('42', [message(1), message(2), message(3)]);
    await ask(9);
    deliver(GatewayDispatchEvents.MessageDeleteBulk, { ids: ['1', '3'], channel_id: '42' });
    const history = await ask(20);

    expect(ids(history)).toEqual(['2', '9', '20']);
  });

  it('shows the bot’s own reply on the next ask, before the Gateway echoes it', async () => {
    await ask(9);
    histories.record(message(10, { author: bot, content: 'Halo!' }));
    const history = await ask(20);

    expect(ids(history)).toEqual(['9', '10', '20']);
  });

  it('keeps the bot’s own reply once when its Gateway echo arrives', async () => {
    await ask(9);
    histories.record(message(10, { author: bot, content: 'Halo!' }));
    hear(message(10, { author: bot, content: 'Halo!' }));
    const history = await ask(20);

    expect(ids(history)).toEqual(['9', '10', '20']);
  });
});

describe('the window of a channel it has read', () => {
  let clock: number;

  async function turn() {
    const history = await ask(++clock);
    histories.record(message(++clock, { author: bot, content: 'Halo!' }));
    return history;
  }

  async function turns(count: number) {
    const asked: APIMessage[][] = [];
    for (let i = 0; i < count; i++) asked.push(await turn());
    return asked;
  }

  beforeEach(() => {
    clock = 49;
    discord.set('42', messages(1, 49));
  });

  it('holds fifty messages through the trigger when the read already has later ones', async () => {
    discord.set('42', messages(1, 63));

    const history = await histories.of(message(60, { author: kyle }));

    expect(ids(history)).toEqual(ids(messages(11, 60)));
    expect(history.at(-1)!.author).toBe(kyle);
  });

  it('keeps the same first message while the History grows from 50 to 70 messages', async () => {
    const asked = await turns(11);

    expect(asked.map((history) => history.length)).toEqual([
      50, 52, 54, 56, 58, 60, 62, 64, 66, 68, 70,
    ]);
    expect(asked.map((history) => history[0]!.id)).toEqual(Array(11).fill('1'));
    asked.slice(1).forEach((history, i) => {
      expect(ids(history.slice(0, asked[i]!.length))).toEqual(ids(asked[i]!));
    });
  });

  it('moves the first message forward in one jump back to 50 once the History would pass 70, then holds it for about 20 messages', async () => {
    const asked = await turns(22);

    expect(asked.map((history) => history.length)).toEqual([
      50, 52, 54, 56, 58, 60, 62, 64, 66, 68, 70, 50, 52, 54, 56, 58, 60, 62, 64, 66, 68, 70,
    ]);
    expect(asked.map((history) => history[0]!.id)).toEqual([
      ...Array(11).fill('1'),
      ...Array(11).fill('23'),
    ]);
  });

  it('starts from a new message once a hundred later ones have pushed out the one it started from', async () => {
    await turn();
    for (let i = 0; i < 100; i++) hear(message(++clock));
    const history = await ask(++clock);

    expect(history).toHaveLength(50);
    expect(history[0]!.id).toBe('103');
  });

  it('starts the window again from a fresh read after the Connection drops', async () => {
    await turn();
    histories.disconnected();
    discord.set('42', messages(1, 51));
    const history = await ask(++clock);

    expect(history).toHaveLength(50);
    expect(history[0]!.id).toBe('3');
  });
});

describe('attachment links', () => {
  const HOUR = 3_600_000;
  const DAY = 24 * HOUR;

  function pasted(id: number, expiresAt: number) {
    const expiry = Math.floor(expiresAt / 1_000).toString(16);
    const url = `https://cdn.discordapp.com/attachments/42/${id}/cat.png?ex=${expiry}&is=0&hm=0`;
    return message(id, { attachments: [{ id: String(id), filename: 'cat.png', url }] });
  }

  function links(history: APIMessage[]) {
    return history.flatMap((said) => said.attachments.map((attachment) => attachment.url));
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.UTC(2026, 10, 2, 12));
    readChannel = async () => [pasted(2, Date.now() + DAY)];
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('reuses a kept link while it is still good', async () => {
    const first = await ask(9);
    vi.advanceTimersByTime(HOUR);
    const history = await ask(20);

    expect(readsOf('42')).toBe(1);
    expect(links(history)).toEqual(links(first));
  });

  it('reads the channel again once a kept link has expired, and hands out the fresh one', async () => {
    const first = await ask(9);
    vi.advanceTimersByTime(DAY + HOUR);
    const history = await ask(20);

    expect(readsOf('42')).toBe(2);
    expect(links(history)).toHaveLength(1);
    expect(links(history)).not.toEqual(links(first));
    expect(ids(history)).toEqual(['2', '20']);
  });

  it('reads the channel again at most once for one ask', async () => {
    readChannel = async () => [pasted(2, Date.now() - HOUR)];

    const history = await ask(9);

    expect(readsOf('42')).toBe(2);
    expect(ids(history)).toEqual(['2', '9']);
  });

  it('ignores an expired link in a message older than the window', async () => {
    readChannel = async () => [pasted(1, Date.now() - HOUR), ...messages(2, 60)];

    await ask(61);

    expect(readsOf('42')).toBe(1);
  });
});

describe('which channels it keeps', () => {
  async function askInChannels(from: number, to: number) {
    for (let channel = from; channel <= to; channel++) await ask(1000 + channel, String(channel));
  }

  it.each([
    ['the Gateway reports Ready', () => deliver(GatewayDispatchEvents.Ready, {})],
    ['the Connection drops', () => histories.disconnected()],
  ])('reads a channel again after %s', async (_, forget) => {
    await ask(9);
    forget();
    await ask(20);

    expect(readsOf('42')).toBe(2);
  });

  it('forgets the least recently used channel once fifty are kept', async () => {
    await askInChannels(1, 50);
    await ask(2000, '1');
    await ask(2001, '51');
    await ask(2002, '2');

    expect(readsOf('1')).toBe(1);
    expect(readsOf('51')).toBe(1);
    expect(readsOf('2')).toBe(2);
  });

  it('treats a message said in a channel as activity, so a busy channel outlasts a quiet one', async () => {
    await askInChannels(1, 50);
    hear(message(1500, { channelId: '1' }));
    await ask(2001, '51');
    await ask(2002, '2');

    expect(readsOf('1')).toBe(1);
    expect(readsOf('2')).toBe(2);
  });

  it('keeps a message said during a read that fifty other channels outlast', async () => {
    discord.set('1', [message(3, { channelId: '1' })]);
    const release = holdRead('1');

    const first = ask(9, '1');
    await vi.waitFor(() => expect(readsOf('1')).toBe(1));
    await askInChannels(2, 51);
    hear(message(12, { channelId: '1' }));
    release();
    await first;
    const history = await ask(200, '1');

    expect(readsOf('1')).toBe(1);
    expect(ids(history)).toEqual(['3', '9', '12', '200']);
  });
});

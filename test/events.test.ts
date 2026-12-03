import type { APIUser, GatewayDispatchPayload } from 'discord-api-types/v10';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { snowflake, voiceStateUpdate } from './fixtures/builders.ts';
import { inProcessEvents } from './fixtures/events.ts';
import { payloadOf, postedReply } from './fixtures/messages.ts';

const bot = { id: '100', username: 'wasabibot', global_name: null } as APIUser;
const fetchMock = vi.fn<typeof fetch>();
let fixture: ReturnType<typeof inProcessEvents>;
let voiceChannel: string | null;
let nextId = 0;

function interactionCreate(data: object, caller: object = { user: { id: '400' } }) {
  return {
    op: 0,
    s: 2,
    t: 'INTERACTION_CREATE',
    d: {
      type: 2,
      id: snowflake(Date.now(), nextId++),
      application_id: '900',
      token: 'interaction-token',
      ...caller,
      data,
    },
  } as unknown as GatewayDispatchPayload;
}

function playRadio(station: string) {
  return interactionCreate(
    {
      type: 1,
      name: 'radio',
      options: [{ type: 1, name: 'play', options: [{ type: 3, name: 'station', value: station }] }],
    },
    { guild_id: '1', member: { user: { id: '400', username: 'kyle' } } },
  );
}

function messageCreate(id: string, { mentions = [bot], dm = false, channel = '300' } = {}) {
  return {
    op: 0,
    s: 2,
    t: 'MESSAGE_CREATE',
    d: {
      id,
      guild_id: dm ? undefined : '1',
      channel_id: channel,
      content: '<@100> hi',
      author: { id: '400', username: 'kyle' },
      mentions,
      attachments: [],
    },
  } as unknown as GatewayDispatchPayload;
}

function replies() {
  return fetchMock.mock.calls
    .filter(
      ([url, init]) => String(url).endsWith('/channels/300/messages') && init?.method === 'POST',
    )
    .map(([, init]) => payloadOf(init!.body));
}

function channelsRepliedIn() {
  return fetchMock.mock.calls
    .filter(([, init]) => init?.method === 'POST')
    .map(([url]) => new URL(String(url)).pathname.match(/\/channels\/(\d+)\/messages$/)?.[1])
    .filter(Boolean);
}

function conchIn(channelId: string, question: string) {
  return interactionCreate(
    { type: 1, name: 'conch', options: [{ type: 3, name: 'question', value: question }] },
    { user: { id: '400' }, channel: { id: channelId, type: 0 } },
  );
}

function callbacks() {
  return fetchMock.mock.calls
    .filter(([url]) => String(url).endsWith('/callback'))
    .map(([, init]) => JSON.parse(init!.body as string));
}

function edits() {
  return fetchMock.mock.calls
    .filter(([url]) => String(url).endsWith('/messages/%40original'))
    .map(([, init]) => JSON.parse(init!.body as string));
}

function voiceStateLookups() {
  return fetchMock.mock.calls
    .map(([url]) => new URL(String(url)).pathname)
    .filter((pathname) => pathname.includes('/voice-states/'));
}

beforeEach(() => {
  voiceChannel = null;
  fetchMock.mockReset().mockImplementation(async (input, init) => {
    const { pathname } = new URL(String(input));
    if (pathname.endsWith('/callback') || pathname.endsWith('/typing')) {
      return new Response(null, { status: 204 });
    }
    if (pathname.endsWith('/messages/%40original')) return Response.json({ id: 'original' });
    if (pathname.includes('/voice-states/')) {
      return voiceChannel
        ? Response.json({ channel_id: voiceChannel })
        : new Response('Unknown Voice State', { status: 404 });
    }
    if (pathname.endsWith('/messages')) {
      return init?.method === 'POST'
        ? Response.json(postedReply(String(input), init, snowflake(), bot))
        : Response.json([]);
    }
    return new Response('Not found', { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  fixture = inProcessEvents();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Gateway events', () => {
  it('answers an interaction once, even when Discord replays it before and after a restart', async () => {
    const conch = interactionCreate({
      type: 1,
      name: 'conch',
      options: [{ type: 3, name: 'question', value: 'Is the sky blue?' }],
    });

    await fixture.events.receive(conch, bot);
    await fixture.events.receive({ ...conch, s: 3 }, bot);
    const restarted = inProcessEvents({ sql: fixture.sql });
    await restarted.events.receive({ ...conch, s: 4 }, bot);

    expect(callbacks()).toEqual([
      { type: 4, data: { content: '> Is the sky blue?\nYes', allowed_mentions: { parse: [] } } },
    ]);
    expect([...fixture.openai.calls, ...restarted.openai.calls]).toEqual([
      expect.objectContaining({ operation: 'decide' }),
    ]);
  });

  it('answers the Mock Message Command', async () => {
    await fixture.events.receive(
      interactionCreate({
        type: 3,
        name: 'Mock',
        target_id: '800',
        resolved: { messages: { '800': { content: 'nice job' } } },
      }),
      bot,
    );

    expect(callbacks()).toEqual([
      { type: 4, data: { content: 'NiCe JoB', allowed_mentions: { parse: [] } } },
    ]);
  });

  it('replies once to each mention or DM and ignores other messages and replayed duplicates', async () => {
    for (const packet of [
      messageCreate('499', { mentions: [] }),
      messageCreate('500'),
      messageCreate('500'),
      messageCreate('501'),
      messageCreate('502', { mentions: [], dm: true }),
    ]) {
      await fixture.events.receive(packet, bot);
    }

    expect(replies().map((reply) => reply.message_reference?.message_id)).toEqual([
      '500',
      '501',
      undefined,
    ]);
  });

  it('answers only in its own channel when copies of Wasabi share one bot', async () => {
    fixture = inProcessEvents({ onlyChannelId: '300' });

    for (const packet of [
      messageCreate('500'),
      messageCreate('501', { channel: '301' }),
      messageCreate('502', { mentions: [], dm: true, channel: '700' }),
      conchIn('301', 'Asked elsewhere?'),
      conchIn('300', 'Asked here?'),
    ]) {
      await fixture.events.receive(packet, bot);
    }

    expect(channelsRepliedIn()).toEqual(['300']);
    expect(callbacks()).toEqual([
      { type: 4, data: { content: '> Asked here?\nYes', allowed_mentions: { parse: [] } } },
    ]);
  });

  it('plays in the voice channel the Gateway has heard the caller join, without asking Discord', async () => {
    await fixture.events.receive(voiceStateUpdate('1', '400', '500'), bot);
    await fixture.events.receive(playRadio('https://ice.example.com/jazz.mp3'), bot);

    expect(voiceStateLookups()).toEqual([]);
    expect(edits()).toEqual([
      { content: 'Playing **ice.example.com** in <#500>.', allowed_mentions: { parse: [] } },
    ]);
  });

  it("asks Discord for the caller's voice channel when the Gateway has no voice state for them", async () => {
    voiceChannel = '600';

    await fixture.events.receive(playRadio('https://ice.example.com/jazz.mp3'), bot);

    expect(voiceStateLookups()).toEqual(['/api/v10/guilds/1/voice-states/400']);
    expect(edits()).toEqual([
      { content: 'Playing **ice.example.com** in <#600>.', allowed_mentions: { parse: [] } },
    ]);
  });

  it("logs a voice event the Radio can't take, without failing the event", async () => {
    fixture.radio.voiceEvent.mockRejectedValue(new Error('Radio unavailable'));

    await expect(
      fixture.events.receive(voiceStateUpdate('1', bot.id, '500'), bot),
    ).resolves.toBeUndefined();

    expect(console.error).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Voice event failed',
        event: 'VOICE_STATE_UPDATE',
        error: expect.objectContaining({ message: 'Radio unavailable' }),
      }),
    );
  });

  it("logs a Chat Reply that can't reach Discord, without failing the event", async () => {
    const otherwise = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) =>
      init?.method === 'POST' && String(input).endsWith('/messages')
        ? Promise.reject(new TypeError('fetch failed'))
        : otherwise(input, init),
    );

    await expect(fixture.events.receive(messageCreate('500'), bot)).resolves.toBeUndefined();

    expect(console.error).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Answering an event failed',
        event: 'MESSAGE_CREATE',
        error: expect.objectContaining({ message: 'fetch failed' }),
      }),
    );
  });
});

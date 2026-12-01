import {
  ApplicationCommandType,
  GatewayDispatchEvents,
  MessageFlags,
  type APIUser,
  type GatewayDispatchPayload,
  type GatewayMessageCreateDispatchData,
} from 'discord-api-types/v10';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { addressesBot, replyToMessage, type ChatOptions } from '../src/chat/index.ts';
import type { SlashCommand } from '../src/commands/command.ts';
import { conch as conchCommand } from '../src/commands/conch.ts';
import { radio } from '../src/commands/radio.ts';
import { createRunner } from '../src/commands/runner.ts';
import type { CommandEnv } from '../src/env.ts';
import { ChannelCache } from '../src/gateway/channel-cache.ts';
import { localVoiceChannel, saveVoiceState } from '../src/gateway/voice-states.ts';
import type { CallOptions, ModelResponse } from '../src/openai.ts';
import { createUsage, type Usage, type UsageKind } from '../src/usage.ts';
import { chooseArgs, snowflake } from './fixtures/builders.ts';
import { spans } from './fixtures/cloudflare-workers.ts';
import { fakeOpenAI, textResponse } from './fixtures/openai.ts';
import { sqlStorage } from './fixtures/sql.ts';

const BOT_ID = '100';
const token = 'bot-token';
const env = {} as CommandEnv;
const bot = { id: BOT_ID, username: 'wasabibot', global_name: 'WasabiBot' } as APIUser;
const kyle = { id: '200', username: 'kyle', global_name: 'Kyle' };
const sam = { id: '300', username: 'sam', global_name: null };
const now = Date.UTC(2026, 10, 2, 12);
const APOLOGY = "Sorry, I couldn't come up with a reply. Try again in a moment.";

const mention = {
  id: '9',
  guild_id: '1',
  channel_id: '42',
  author: kyle,
  content: `<@${BOT_ID}> what should we play?`,
  mentions: [bot],
} as unknown as GatewayMessageCreateDispatchData;

interface Request {
  input: { type?: string; call_id?: string; output?: string }[];
  instructions: string;
  tools: { type: string; name?: string }[];
  tool_choice: string;
  prompt_cache_key?: string;
}

const fetchMock = vi.fn<typeof fetch>();
let sql: SqlStorage;
let historyResponse: Response;
let respond: (body: Request, options: CallOptions) => ModelResponse | Promise<ModelResponse>;
let openai: ReturnType<typeof fakeOpenAI>;
let usage: Usage;
let channelCache: ChannelCache;
let nextReplyId: number;

function response(output: object[], extra: object = {}) {
  const text = output
    .flatMap((item) => ('content' in item ? (item.content as { text: string }[]) : []))
    .map((content) => content.text)
    .join('');
  return { object: 'response', status: 'completed', output, output_text: text, ...extra };
}

function toolCalls(...calls: [name: string, args: object][]) {
  return response(
    calls.map(([name, args], i) => ({
      type: 'function_call',
      id: `fc_${i}`,
      call_id: `call_${i}`,
      name,
      arguments: JSON.stringify(args),
      status: 'completed',
    })),
  ) as unknown as ModelResponse;
}

function answered(request: Request) {
  return request.input.some((item) => item.type === 'function_call_output');
}

function calls(path: string) {
  return fetchMock.mock.calls.filter(([url]) => String(url).includes(path));
}

function requests() {
  return openai.calls
    .filter((call) => call.operation === 'respond')
    .map((call) => call.body as Request);
}

function sentPost() {
  const [post] = calls('/channels/42/messages').filter(([, init]) => init?.method === 'POST');
  return post![1]!;
}

function sentReply() {
  const { body } = sentPost();
  return JSON.parse(
    body instanceof FormData ? (body.get('payload_json') as string) : (body as string),
  );
}

function options(extra: Partial<ChatOptions> = {}): ChatOptions {
  const using = extra.usage ?? usage;
  return { bot, token, usage: using, runner: createRunner(env, using), channelCache, ...extra };
}

function createdPacket(message: object) {
  return {
    t: GatewayDispatchEvents.MessageCreate,
    d: message,
  } as unknown as GatewayDispatchPayload;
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

function radioCommandEnv(guildRadio: object, radioPlayerStop = vi.fn().mockResolvedValue(false)) {
  return {
    DISCORD_BOT_TOKEN: token,
    RADIO: { getByName: (name: string) => (name === '1' ? guildRadio : undefined) },
    RADIO_PLAYER: {
      getByName: (name: string) => (name === '1' ? { stop: radioPlayerStop } : undefined),
    },
    localVoiceChannel: (guildId: string, userId: string) => localVoiceChannel(sql, guildId, userId),
  } as unknown as CommandEnv;
}

function chatSpan() {
  return spans.find((span) => span.name === 'chat')!;
}

function span(name: string) {
  return spans.find((span) => span.name === name)?.attributes;
}

function usesLeft(kind: UsageKind, userId = kyle.id) {
  let left = 0;
  while (usage.hold(kind, userId).ok) left++;
  return left;
}

beforeEach(() => {
  fetchMock.mockReset();
  sql = sqlStorage();
  spans.length = 0;
  historyResponse = Response.json([]);
  channelCache = new ChannelCache();
  nextReplyId = 10;
  respond = () => textResponse('Halo!');
  fetchMock.mockImplementation(async (url, init) => {
    const path = String(url);
    if (path.endsWith('/typing')) return new Response(null, { status: 204 });
    if (path.startsWith('https://cdn.discordapp.com/')) {
      return new Response(new Uint8Array([137, 80, 78, 71]));
    }
    if (path.includes('/messages?')) return historyResponse.clone();
    if (init?.method === 'POST') return Response.json(postedReply(path, init));
    return Response.json({ id: 'reply' });
  });
  vi.stubGlobal('fetch', fetchMock);
  openai = fakeOpenAI({ respond: (body, options) => respond(body as unknown as Request, options) });
  usage = createUsage(sql, openai, () => now);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('addressesBot', () => {
  it.each([
    ['a person mentions the bot', '1', kyle, [bot], true],
    ['a person mentions someone else', '1', kyle, [sam], false],
    ['nobody is mentioned', '1', kyle, [], false],
    ['another bot mentions the bot', '1', { ...sam, bot: true }, [bot], false],
    ['a person DMs the bot', undefined, kyle, [], true],
    ['a bot DMs the bot', undefined, { ...sam, bot: true }, [], false],
  ])('%s → %s', (_, guild_id, author, mentions, expected) => {
    const message = { guild_id, author, mentions } as unknown as GatewayMessageCreateDispatchData;
    expect(addressesBot(message, bot)).toBe(expected);
  });
});

describe('replyToMessage', () => {
  it('sends recent history to the model in order and replies to the mention', async () => {
    historyResponse = Response.json([
      { id: '3', author: bot, content: 'Hi Sam!', mentions: [] },
      {
        id: '2',
        author: sam,
        content: `hey <@${BOT_ID}> and <@${kyle.id}>`,
        mentions: [bot, kyle],
      },
      { id: '1', author: kyle, content: '', mentions: [] },
    ]);

    await replyToMessage(mention, options());

    expect(calls('/messages?')).toHaveLength(1);
    expect(calls('/channels/42/typing')).toHaveLength(1);
    const [request] = requests();
    expect(request!.input).toEqual([
      { role: 'user', content: 'sam: hey @WasabiBot and @Kyle' },
      { role: 'assistant', content: 'Hi Sam!' },
      { role: 'user', content: 'Kyle: @WasabiBot what should we play?' },
    ]);
    expect(request!.tools.map((tool) => tool.name ?? tool.type)).toEqual(
      expect.arrayContaining(['choose', 'radio_search', 'web_search', 'code_interpreter']),
    );
    expect(request!.instructions).toContain(
      'You are WasabiBot, a bot chatting in a Discord channel',
    );
    expect(sentReply()).toEqual({
      content: 'Halo!',
      message_reference: { message_id: '9', fail_if_not_exists: false },
      allowed_mentions: { parse: [], replied_user: true },
      flags: MessageFlags.SuppressEmbeds,
    });
  });

  it('reads a channel’s history from Discord once, then reuses it on the next Chat Reply', async () => {
    const later = { ...mention, id: '20', content: `<@${BOT_ID}> and tacos?` };

    await replyToMessage(mention, options());
    await replyToMessage(later as unknown as GatewayMessageCreateDispatchData, options());

    expect(calls('/messages?')).toHaveLength(1);
    expect(requests()).toHaveLength(2);
  });

  it('shows the model Wasabi’s own earlier reply on the next turn', async () => {
    const later = { ...mention, id: '20', content: `<@${BOT_ID}> and tacos?` };

    await replyToMessage(mention, options());
    await replyToMessage(later as unknown as GatewayMessageCreateDispatchData, options());

    expect(requests()[1]!.input).toEqual([
      { role: 'user', content: 'Kyle: @WasabiBot what should we play?' },
      { role: 'assistant', content: 'Halo!' },
      { role: 'user', content: 'Kyle: @WasabiBot and tacos?' },
    ]);
  });

  it('posts a text-only reply as JSON rather than multipart', async () => {
    await replyToMessage(mention, options());

    expect(new Headers(sentPost().headers).get('Content-Type')).toBe('application/json');
    expect(sentPost().body).not.toBeInstanceOf(FormData);
  });

  it('answers a DM that does not mention the bot with a plain message', async () => {
    const dm = { ...mention, guild_id: undefined, content: 'what should we play?', mentions: [] };

    await replyToMessage(dm as unknown as GatewayMessageCreateDispatchData, options());

    const [request] = requests();
    expect(request!.input).toEqual([{ role: 'user', content: 'Kyle: what should we play?' }]);
    expect(request!.instructions).toContain('You are WasabiBot, a bot chatting in a Discord DM');
    expect(request!.instructions).not.toContain('server');
    expect(sentReply()).toEqual({
      content: 'Halo!',
      allowed_mentions: { parse: [], replied_user: true },
      flags: MessageFlags.SuppressEmbeds,
    });
  });

  it('refuses over the User Limit without asking the model', async () => {
    for (let i = 0; i < 100; i++) usage.hold('text', kyle.id);

    await replyToMessage(mention, options());

    expect(requests()).toHaveLength(0);
    expect(sentReply().content).toBe(
      "You've used all 100 of your requests for today. Try again in 24h 0m.",
    );
    expect(chatSpan().attributes['outcome']).toBe('limited');
  });

  it('refuses over the Shared Limit without asking the model', async () => {
    for (let i = 0; i < 100; i++) usage.hold('text', sam.id);
    for (let i = 0; i < 100; i++) usage.hold('text', '400');

    await replyToMessage(mention, options());

    expect(requests()).toHaveLength(0);
    expect(sentReply().content).toBe(
      "I've used all 200 of my requests for today across everyone. Try again in 24h 0m.",
    );
    expect(chatSpan().attributes['outcome']).toBe('limited');
  });

  it('still replies from the mention alone when history cannot be read', async () => {
    historyResponse = new Response('Missing Access', { status: 403 });

    await replyToMessage(mention, options());

    expect(requests()[0]!.input).toEqual([
      { role: 'user', content: 'Kyle: @WasabiBot what should we play?' },
    ]);
    expect(sentReply().content).toBe('Halo!');
  });

  it('cuts replies down to Discord’s 2,000-character limit', async () => {
    respond = () => textResponse('a'.repeat(2_500));

    await replyToMessage(mention, options());

    expect(sentReply().content).toBe(`${'a'.repeat(1_999)}…`);
  });

  it('runs every command the model calls and notes them under the reply', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.9);
    respond = (request) =>
      answered(request)
        ? textResponse('Go with Overwatch, and the conch agrees!')
        : toolCalls(['choose', chooseArgs], ['conch', { question: 'Is Overwatch good?' }]);

    await replyToMessage(mention, options());

    const all = requests();
    expect(all).toHaveLength(2);
    expect(all[1]!.input.slice(-4)).toMatchObject([
      { type: 'function_call', call_id: 'call_0' },
      { type: 'function_call', call_id: 'call_1' },
      {
        type: 'function_call_output',
        call_id: 'call_0',
        output: 'Choosing between: WoW, Overwatch\nI choose **Overwatch**!',
      },
      { type: 'function_call_output', call_id: 'call_1', output: 'Yes' },
    ]);
    expect(calls('/channels/42/typing')).toHaveLength(1);
    expect(sentReply().content).toBe(
      'Go with Overwatch, and the conch agrees!\n-# used /choose, /conch',
    );
  });

  it('asks each round with only what came before it', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.9);
    respond = (request) =>
      answered(request) ? textResponse('Overwatch it is') : toolCalls(['choose', chooseArgs]);

    await replyToMessage(mention, options());

    const [first, second] = requests();
    expect(first!.input).toEqual([
      { role: 'user', content: 'Kyle: @WasabiBot what should we play?' },
    ]);
    expect(second!.input).toEqual([
      { role: 'user', content: 'Kyle: @WasabiBot what should we play?' },
      expect.objectContaining({ type: 'function_call', call_id: 'call_0' }),
      {
        type: 'function_call_output',
        call_id: 'call_0',
        output: 'Choosing between: WoW, Overwatch\nI choose **Overwatch**!',
      },
    ]);
  });

  it('sends a command’s result as the reply when the model says to, without asking the model again or typing after it', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.9);
    let typing = 0;
    let typed = 0;
    let typedBeforeReply = 0;
    const otherwise = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url, init) => {
      const path = String(url);
      if (path.endsWith('/typing')) {
        typing++;
        await new Promise((resolve) => setTimeout(resolve, 20));
        typed++;
        return new Response(null, { status: 204 });
      }
      if (path.endsWith('/channels/42/messages') && init?.method === 'POST') {
        typedBeforeReply = typed;
      }
      return otherwise(url, init);
    });
    respond = () => toolCalls(['choose', { ...chooseArgs, reply_with_result: true }]);

    await replyToMessage(mention, options());

    expect(requests()).toHaveLength(1);
    expect(sentReply().content).toBe(
      'Choosing between: WoW, Overwatch\nI choose **Overwatch**!\n-# used /choose',
    );
    expect(typing).toBe(1);
    expect(typedBeforeReply).toBe(typing);
  });

  it('sends an image a command makes as the reply when the model says to', async () => {
    respond = () => toolCalls(['imagine', { prompt: 'a frog in a hat', reply_with_result: true }]);

    await replyToMessage(mention, options());

    expect(requests()).toHaveLength(1);
    expect(sentReply()).toMatchObject({
      content: '> a frog in a hat\n-# used /imagine',
      attachments: [{ id: 0, filename: 'image.png' }],
    });
  });

  it.each([
    [
      'another command in the round needs it',
      [
        ['choose', { ...chooseArgs, reply_with_result: true }],
        ['conch', { question: 'Is Overwatch good?', reply_with_result: false }],
      ],
    ],
    ['the command fails', [['choose', { ...chooseArgs, option2: ' ', reply_with_result: true }]]],
    ['it searched for a station', [['radio_search', { query: 'jazz' }]]],
  ] as [string, [string, object][]][])('asks the model again when %s', async (_, round) => {
    const otherwise = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url, init) =>
      String(url).includes('radio-browser.info') ? Response.json([]) : otherwise(url, init),
    );
    respond = (request) => (answered(request) ? textResponse('Done') : toolCalls(...round));

    await replyToMessage(mention, options());

    expect(requests()).toHaveLength(2);
    expect(sentReply().content).toMatch(/^Done/);
  });

  it('searches for a station, then plays its pick in the server it was asked in', async () => {
    const rock = {
      stationuuid: 'd28420a4-eccf-47a2-ace1-088c7e7cb7e0',
      name: 'Classic Rock 109',
      codec: 'MP3',
      bitrate: 128,
      countrycode: 'US',
      tags: 'classic rock',
      votes: 5_000,
      clickcount: 80,
    };
    const streamUrl = 'http://stream.example.com/rock.mp3';
    const play = vi.fn().mockResolvedValue(undefined);
    const isPlaying = vi.fn().mockResolvedValue(false);
    const radioPlayerStop = vi.fn().mockResolvedValue(false);
    const radioEnv = radioCommandEnv({ play, isPlaying }, radioPlayerStop);
    const otherwise = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/json/stations/search') return Response.json([rock]);
      if (url.pathname === `/json/url/${rock.stationuuid}`) {
        return Response.json({ ok: true, name: rock.name, url: streamUrl });
      }
      if (url.pathname === '/api/v10/guilds/1/voice-states/200') {
        return Response.json({ channel_id: '400' });
      }
      return otherwise(input, init);
    });
    let searchResult = '';
    const rounds = [
      () => toolCalls(['radio_search', { query: 'classic rock' }]),
      (request: Request) => {
        searchResult = request.input.at(-1)!.output!;
        return toolCalls(['radio_play', { station: rock.stationuuid }]);
      },
      () => textResponse('Cranking up Classic Rock 109!'),
    ];
    respond = (request) => rounds.shift()!(request);

    await replyToMessage(
      { ...mention, content: `<@${BOT_ID}> find me a good classic rock station` },
      options({ runner: createRunner(radioEnv, usage) }),
    );

    expect(JSON.parse(searchResult)).toEqual([
      expect.objectContaining({ id: rock.stationuuid, name: 'Classic Rock 109', votes: 5_000 }),
    ]);
    expect(radioPlayerStop).toHaveBeenCalledOnce();
    expect(play).toHaveBeenCalledExactlyOnceWith('1', '400', {
      name: 'Classic Rock 109',
      url: streamUrl,
    });
    expect(radioPlayerStop.mock.invocationCallOrder[0]).toBeLessThan(
      play.mock.invocationCallOrder[0]!,
    );
    expect(sentReply().content).toBe('Cranking up Classic Rock 109!\n-# used /radio play');
  });

  it('plays the channel the Gateway already has the caller in, without asking Discord', async () => {
    saveVoiceState(sql, '1', { user_id: kyle.id, channel_id: '401' });
    const play = vi.fn().mockResolvedValue(undefined);
    const isPlaying = vi.fn().mockResolvedValue(false);
    respond = () =>
      toolCalls([
        'radio_play',
        { station: 'http://stream.example.com/rock.mp3', reply_with_result: true },
      ]);

    await replyToMessage(
      mention,
      options({ runner: createRunner(radioCommandEnv({ play, isPlaying }), usage) }),
    );

    expect(calls('/voice-states/')).toEqual([]);
    expect(play).toHaveBeenCalledExactlyOnceWith('1', '401', {
      name: 'stream.example.com',
      url: 'http://stream.example.com/rock.mp3',
    });
    expect(sentReply().content).toBe(
      'Playing **stream.example.com** in <#401>.\n-# used /radio play',
    );
  });

  it('asks Discord for the caller’s voice channel when the Gateway has no record of it', async () => {
    const play = vi.fn().mockResolvedValue(undefined);
    const isPlaying = vi.fn().mockResolvedValue(false);
    const otherwise = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) =>
      new URL(String(input)).pathname === '/api/v10/guilds/1/voice-states/200'
        ? Response.json({ channel_id: '400' })
        : otherwise(input, init),
    );
    respond = () =>
      toolCalls([
        'radio_play',
        { station: 'http://stream.example.com/rock.mp3', reply_with_result: true },
      ]);

    await replyToMessage(
      mention,
      options({ runner: createRunner(radioCommandEnv({ play, isPlaying }), usage) }),
    );

    expect(calls('/voice-states/')).toHaveLength(1);
    expect(play).toHaveBeenCalledExactlyOnceWith('1', '400', {
      name: 'stream.example.com',
      url: 'http://stream.example.com/rock.mp3',
    });
  });

  it('tells the model the caller must join a voice channel when Discord has no voice state for them', async () => {
    const play = vi.fn().mockResolvedValue(undefined);
    const isPlaying = vi.fn().mockResolvedValue(false);
    const otherwise = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) =>
      new URL(String(input)).pathname === '/api/v10/guilds/1/voice-states/200'
        ? new Response(null, { status: 404 })
        : otherwise(input, init),
    );
    let toolOutput = '';
    const rounds = [
      () => toolCalls(['radio_play', { station: 'http://stream.example.com/rock.mp3' }]),
      (request: Request) => {
        toolOutput = request.input.at(-1)!.output!;
        return textResponse('Join a voice channel first, then ask me again.');
      },
    ];
    respond = (request) => rounds.shift()!(request);

    await replyToMessage(
      mention,
      options({ runner: createRunner(radioCommandEnv({ play, isPlaying }), usage) }),
    );

    expect(toolOutput).toBe('Error: Join a voice channel first.');
    expect(play).not.toHaveBeenCalled();
  });

  it('attaches images that commands make to the reply', async () => {
    respond = (request) =>
      answered(request)
        ? textResponse('Here you go!')
        : toolCalls(['imagine', { prompt: 'a frog in a hat' }]);

    await replyToMessage(mention, options());

    const [, second] = requests();
    expect(second!.input.at(-1)).toEqual({
      type: 'function_call_output',
      call_id: 'call_0',
      output: '> a frog in a hat\nThe image is attached to your reply.',
    });
    expect(openai.calls.find((call) => call.operation === 'generateImage')?.body).toMatchObject({
      prompt: 'a frog in a hat',
    });
    expect(sentReply()).toMatchObject({
      content: 'Here you go!\n-# used /imagine',
      attachments: [{ id: 0, filename: 'image.png' }],
    });
    expect(sentPost().body).toBeInstanceOf(FormData);
    const file = (sentPost().body as FormData).get('files[0]') as File;
    expect(file.type).toBe('image/png');
    expect(await file.text()).toBe('image');
  });

  it("replies with the command's result when the model adds no text after it", async () => {
    const stubRadio: SlashCommand = {
      ...radio,
      async execute() {
        return { content: 'Playing **Classic Rock 109** in <#400>.' };
      },
    };
    respond = (request) =>
      answered(request) ? textResponse('') : toolCalls(['radio_play', { station: 'rock-1' }]);

    await replyToMessage(
      mention,
      options({ runner: createRunner(env, usage, { commands: [stubRadio] }) }),
    );

    expect(sentReply().content).toBe(
      'Playing **Classic Rock 109** in <#400>.\n-# used /radio play',
    );
    expect(console.error).not.toHaveBeenCalled();
  });

  it('still sends images when the model adds no text', async () => {
    respond = (request) =>
      answered(request)
        ? textResponse('  ')
        : toolCalls(['imagine', { prompt: 'a frog in a hat' }]);

    await replyToMessage(mention, options());

    expect(sentReply()).toMatchObject({
      content: '-# used /imagine',
      attachments: [{ id: 0, filename: 'image.png' }],
    });
  });

  it('logs what the model returned when there is nothing to send', async () => {
    respond = () =>
      response([{ type: 'code_interpreter_call', id: 'ci_0', code: 'import PIL', outputs: null }], {
        status: 'incomplete',
        incomplete_details: { reason: 'max_output_tokens' },
      }) as unknown as ModelResponse;

    await replyToMessage(mention, options());

    expect(console.error).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Chat reply failed',
        error: expect.objectContaining({
          message:
            'OpenAI returned no text (status incomplete: max_output_tokens; output: code_interpreter_call)',
        }),
        input: mention.content,
      }),
    );
    expect(sentReply().content).toBe(APOLOGY);
  });

  it('answers from a web search in one round', async () => {
    const search = {
      type: 'web_search_call',
      id: 'ws_0',
      status: 'completed',
      action: { type: 'search', query: 'overwatch patch notes' },
    };
    const answer = 'A new hero dropped ([blizzard.com](https://blizzard.com/news))';
    respond = () =>
      response([
        search,
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: answer }] },
      ]) as unknown as ModelResponse;

    await replyToMessage(mention, options());

    expect(requests()).toHaveLength(1);
    expect(sentReply().content).toBe(answer);
  });

  it('keeps hosted tool calls in context when the model also runs a command', async () => {
    const search = {
      type: 'web_search_call',
      id: 'ws_0',
      status: 'completed',
      action: { type: 'search', query: 'best game right now' },
    };
    respond = (request) =>
      answered(request)
        ? textResponse('Overwatch it is')
        : (response([
            search,
            {
              type: 'function_call',
              id: 'fc_0',
              call_id: 'call_0',
              name: 'choose',
              arguments: JSON.stringify(chooseArgs),
              status: 'completed',
            },
          ]) as unknown as ModelResponse);

    await replyToMessage(mention, options());

    expect(requests()[1]!.input.slice(-3)).toMatchObject([
      search,
      { type: 'function_call', call_id: 'call_0' },
      { type: 'function_call_output', call_id: 'call_0' },
    ]);
    expect(sentReply().content).toBe('Overwatch it is\n-# used /choose');
  });

  it('makes the model answer after 3 rounds of commands', async () => {
    respond = (request) =>
      request.tool_choice === 'none'
        ? textResponse('Out of ideas')
        : toolCalls(['choose', chooseArgs]);

    await replyToMessage(mention, options());

    expect(requests().map((request) => request.tool_choice)).toEqual([
      'auto',
      'auto',
      'auto',
      'none',
    ]);
    expect(sentReply().content).toBe('Out of ideas\n-# used /choose');
  });

  it('keeps the command note when cutting a long reply down', async () => {
    respond = (request) =>
      answered(request) ? textResponse('a'.repeat(2_500)) : toolCalls(['choose', chooseArgs]);

    await replyToMessage(mention, options());

    const { content } = sentReply();
    expect(content).toHaveLength(2_000);
    expect(content.endsWith('a…\n-# used /choose')).toBe(true);
  });

  describe('caption this', () => {
    const attachment = (id: string, contentType = 'image/png') => ({
      id,
      filename: `${id}.png`,
      content_type: contentType,
      size: 4,
      url: `https://cdn.discordapp.com/attachments/42/${id}/${id}.png`,
    });
    const captionThis = (extra: object = {}) =>
      ({
        ...mention,
        content: `<@${BOT_ID}> caption this`,
        ...extra,
      }) as unknown as GatewayMessageCreateDispatchData;
    const downloads = () => calls('https://cdn.discordapp.com/').map(([url]) => String(url));

    beforeEach(() => {
      respond = (request) => {
        if (JSON.stringify(request.input).includes('input_image')) {
          return textResponse('Me when the build passes');
        }
        return answered(request)
          ? textResponse('Me when the build passes')
          : toolCalls(['caption', {}]);
      };
    });

    it.each([
      [
        'attached to the mention',
        {
          attachments: [attachment('own')],
          referenced_message: { attachments: [attachment('re')] },
        },
        'own',
      ],
      [
        'on the message it replies to',
        { attachments: [], referenced_message: { attachments: [attachment('re')] } },
        're',
      ],
      ['most recent in the channel', {}, 'new'],
    ])('captions the image %s', async (_, extra, id) => {
      historyResponse = Response.json([
        {
          id: '3',
          author: sam,
          content: 'notes',
          mentions: [],
          attachments: [attachment('doc', 'text/plain')],
        },
        { id: '2', author: sam, content: '', mentions: [], attachments: [attachment('new')] },
        { id: '1', author: kyle, content: '', mentions: [], attachments: [attachment('old')] },
      ]);

      await replyToMessage(captionThis(extra), options());

      const url = `https://cdn.discordapp.com/attachments/42/${id}/${id}.png`;
      expect(downloads()).toEqual([]);
      expect(JSON.stringify(requests()[1]!.input)).toContain(url);
      expect(requests()[2]!.input.at(-1)).toMatchObject({
        type: 'function_call_output',
        output: 'Me when the build passes',
      });
      expect(sentReply().content).toBe('Me when the build passes\n-# used /caption');
      expect(new Headers(sentPost().headers).get('Content-Type')).toBe('application/json');
      expect(span('/caption')).toEqual({ outcome: 'ok', use: 'covered' });
      expect(usesLeft('text')).toBe(99);
    });

    describe('with the image link from channel history', () => {
      const signed = (id: string, expires: number) => ({
        ...attachment(id),
        url: `https://cdn.discordapp.com/attachments/42/${id}/${id}.png?ex=${expires.toString(16)}&is=0&hm=0`,
      });
      const hourAgo = Math.floor(Date.now() / 1_000) - 3_600;
      const hourAhead = Math.floor(Date.now() / 1_000) + 3_600;
      const pastedImage = (expires: number) => [
        { id: '2', author: sam, content: '', mentions: [], attachments: [signed('old', expires)] },
      ];

      it('reads the channel again when the cached image link has expired', async () => {
        const reads = [pastedImage(hourAgo), pastedImage(hourAhead)];
        const otherwise = fetchMock.getMockImplementation()!;
        fetchMock.mockImplementation(async (url, init) =>
          String(url).includes('/messages?') ? Response.json(reads.shift()) : otherwise(url, init),
        );

        await replyToMessage(captionThis(), options());

        expect(calls('/messages?')).toHaveLength(2);
        expect(JSON.stringify(requests()[1]!.input)).toContain(`ex=${hourAhead.toString(16)}`);
        expect(JSON.stringify(requests()[1]!.input)).not.toContain(`ex=${hourAgo.toString(16)}`);
        expect(sentReply().content).toBe('Me when the build passes\n-# used /caption');
      });

      it('reuses the cached image while its link is still good', async () => {
        historyResponse = Response.json(pastedImage(hourAhead));

        await replyToMessage(captionThis(), options());

        expect(calls('/messages?')).toHaveLength(1);
        expect(JSON.stringify(requests()[1]!.input)).toContain(`ex=${hourAhead.toString(16)}`);
      });
    });

    it('tells the model when there is no image to caption', async () => {
      await replyToMessage(captionThis(), options());

      expect(downloads()).toEqual([]);
      expect(requests()[1]!.input.at(-1)).toMatchObject({
        type: 'function_call_output',
        output: 'Error: Upload a PNG, JPEG, WebP, or GIF image to caption.',
      });
    });
  });

  it('gives up and apologizes when the reply runs out of time', async () => {
    const deadline = new AbortController();
    respond = () => new Promise(() => {});

    const reply = replyToMessage(mention, options({ signal: deadline.signal }));
    await vi.waitFor(() => expect(requests()).toHaveLength(1));
    deadline.abort();
    await reply;

    expect(sentReply().content).toBe(APOLOGY);
    expect(chatSpan().attributes['use']).toBe('counted');
  });

  it('apologizes, and still counts the Use, when the model provider fails', async () => {
    respond = () => Promise.reject(new Error('401 Unauthorized'));

    await replyToMessage(mention, options());

    expect(sentReply().content).toBe(APOLOGY);
    expect(console.error).toHaveBeenCalled();
    expect(chatSpan().attributes).toMatchObject({ use: 'counted', outcome: 'error' });
  });

  it('counts the Use when Discord refuses the reply', async () => {
    const otherwise = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url, init) =>
      init?.method === 'POST' && String(url).endsWith('/channels/42/messages')
        ? new Response('Missing Permissions', { status: 403 })
        : otherwise(url, init),
    );

    await replyToMessage(mention, options());

    expect(requests()).toHaveLength(1);
    expect(chatSpan().attributes).toMatchObject({ use: 'counted', outcome: 'error' });
  });

  it('refunds the Use when it fails before asking the model', async () => {
    const otherwise = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url, init) => {
      if (String(url).includes('/messages?')) throw new TypeError('Network connection lost');
      return otherwise(url, init);
    });

    await replyToMessage(mention, options());

    expect(requests()).toEqual([]);
    expect(sentReply().content).toBe(APOLOGY);
    expect(chatSpan().attributes).toMatchObject({ use: 'refunded', outcome: 'error' });
  });

  it("says it isn't set up when there is no model provider, and holds no Use", async () => {
    await replyToMessage(mention, options({ usage: createUsage(sql, undefined, () => now) }));

    expect(sentReply().content).toBe("That isn't set up yet.");
    expect(calls('/messages?')).toEqual([]);
    expect(chatSpan().attributes['outcome']).toBe('not_set_up');
    expect(chatSpan().attributes).not.toHaveProperty('use');
  });

  it('traces the reply, including how old the message was when it arrived', async () => {
    await replyToMessage({ ...mention, id: snowflake(Date.now() - 2_000) }, options());

    expect(spans.map((span) => span.name)).toEqual(['chat']);
    expect(chatSpan().attributes).toEqual({
      messageId: expect.any(String),
      channelId: '42',
      guildId: '1',
      userId: '200',
      dm: false,
      ageMs: expect.any(Number),
      history: 0,
      image: false,
      use: 'counted',
      outcome: 'ok',
    });
    expect(chatSpan().attributes['ageMs']).toBeGreaterThanOrEqual(2_000);
  });
});

describe('prompt_cache_key on Chat Replies', () => {
  it('sends one key for a channel on every model call, and another key for a different channel', async () => {
    respond = (request) =>
      answered(request) ? textResponse('Overwatch it is') : toolCalls(['choose', chooseArgs]);

    await replyToMessage(mention, options());
    await replyToMessage(
      { ...mention, id: '400', channel_id: '43' } as unknown as GatewayMessageCreateDispatchData,
      options(),
    );

    const [first, second, other, otherAgain] = requests().map(
      (request) => request.prompt_cache_key,
    );
    expect(first).toEqual(expect.any(String));
    expect(second).toBe(first);
    expect(other).not.toBe(first);
    expect(otherAgain).toBe(other);
  });
});

describe('the history window of a cached channel', () => {
  let clock: number;

  const note = (id: number, content: string) => ({
    id: String(id),
    channel_id: '42',
    author: sam,
    content,
    mentions: [],
    attachments: [],
  });

  const hear = (content: string) => channelCache.apply(createdPacket(note(++clock, content)));

  const ask = async (content: string) => {
    const trigger = { ...mention, id: String(++clock), content: `<@${BOT_ID}> ${content}` };
    channelCache.apply(createdPacket(trigger));
    nextReplyId = ++clock;
    await replyToMessage(trigger as GatewayMessageCreateDispatchData, options());
  };

  const inputs = () => requests().map((request) => request.input);

  beforeEach(() => {
    clock = 49;
    historyResponse = Response.json(
      Array.from({ length: 49 }, (_, i) => note(i + 1, `note ${i + 1}`)),
    );
  });

  it('holds fifty messages through the mention when the cold read already has later ones', async () => {
    const trigger = { ...mention, id: '60' } as GatewayMessageCreateDispatchData;
    const history = [
      ...Array.from({ length: 59 }, (_, i) => note(i + 1, `note ${i + 1}`)),
      trigger,
      ...Array.from({ length: 3 }, (_, i) => note(61 + i, `later ${i + 1}`)),
    ];
    const otherwise = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/v10/channels/42/messages') {
        return Response.json(history.slice(-Number(url.searchParams.get('limit'))).reverse());
      }
      return otherwise(input, init);
    });

    await replyToMessage(trigger, options());

    expect(inputs()[0]).toHaveLength(50);
    expect(inputs()[0]!.at(-1)).toEqual({
      role: 'user',
      content: 'Kyle: @WasabiBot what should we play?',
    });
  });

  it('keeps the same starting message while the history grows from 50 to 70 messages', async () => {
    for (let turn = 0; turn < 11; turn++) await ask('what next?');

    const prompts = inputs();
    expect(prompts.map((input) => input.length)).toEqual([
      50, 52, 54, 56, 58, 60, 62, 64, 66, 68, 70,
    ]);
    expect(prompts.map((input) => input[0])).toEqual(
      Array(11).fill({ role: 'user', content: 'sam: note 1' }),
    );
    prompts.slice(1).forEach((input, i) => {
      expect(JSON.stringify(input.slice(0, prompts[i]!.length))).toBe(JSON.stringify(prompts[i]));
    });
  });

  it('moves the starting message forward in one jump back to 50 once the history would pass 70, then holds it for about 20 messages', async () => {
    for (let turn = 0; turn < 22; turn++) await ask('what next?');

    const prompts = inputs();
    expect(prompts.map((input) => input.length)).toEqual([
      50, 52, 54, 56, 58, 60, 62, 64, 66, 68, 70, 50, 52, 54, 56, 58, 60, 62, 64, 66, 68, 70,
    ]);
    expect(prompts.map((input) => input[0])).toEqual([
      ...Array(11).fill({ role: 'user', content: 'sam: note 1' }),
      ...Array(11).fill({ role: 'user', content: 'sam: note 23' }),
    ]);
  });

  it('chooses a new starting message when the cache has dropped the one it was anchored to', async () => {
    await ask('first');
    for (let i = 0; i < 100; i++) hear(`chatter ${i}`);
    await ask('again');

    const again = inputs()[1]!;
    expect(again).toHaveLength(50);
    expect(again[0]).toEqual({ role: 'user', content: 'sam: chatter 51' });
  });

  it('starts the window again from freshly read history once the channel cache is cleared', async () => {
    await ask('first');
    channelCache.clear();
    historyResponse = Response.json(
      Array.from({ length: 50 }, (_, i) => note(i + 1, `note ${i + 1}`)),
    );
    await ask('second');

    const second = inputs()[1]!;
    expect(second).toHaveLength(50);
    expect(second[0]).toEqual({ role: 'user', content: 'sam: note 2' });
  });
});

describe('typing indicator while a Chat Reply runs', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('refreshes the indicator 8 seconds after it started while a slow command runs', async () => {
    let finish!: (result: { content: string }) => void;
    const finished = new Promise<{ content: string }>((resolve) => (finish = resolve));
    const slow: SlashCommand = {
      definition: { name: 'wait', description: 'Waits.', type: ApplicationCommandType.ChatInput },
      execute: () => finished,
    };
    respond = (request) =>
      answered(request) ? textResponse('Waited it out') : toolCalls(['wait', {}]);

    const reply = replyToMessage(
      mention,
      options({ runner: createRunner(env, usage, { commands: [slow] }) }),
    );
    await vi.advanceTimersByTimeAsync(7_999);
    expect(calls('/channels/42/typing')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls('/channels/42/typing')).toHaveLength(2);
    finish({ content: 'waited' });
    await reply;

    expect(sentReply().content).toBe('Waited it out\n-# used /wait');
  });

  it('refreshes the indicator when a tool round starts 8 seconds after the last request', async () => {
    respond = (request) =>
      answered(request)
        ? textResponse('Overwatch it is')
        : new Promise((resolve) =>
            setTimeout(() => resolve(toolCalls(['choose', chooseArgs])), 8_000),
          );

    const reply = replyToMessage(mention, options());
    await vi.advanceTimersByTimeAsync(7_999);
    expect(calls('/channels/42/typing')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls('/channels/42/typing')).toHaveLength(2);
    await reply;

    expect(sentReply().content).toBe('Overwatch it is\n-# used /choose');
  });
});

describe('Commands a Chat Reply runs', () => {
  it('covers a text Command with the Chat Reply’s one text Use', async () => {
    respond = (request) =>
      answered(request)
        ? textResponse('The conch says yes')
        : toolCalls(['conch', { question: 'Is Overwatch good?' }]);

    await replyToMessage(mention, options());

    expect(openai.calls.map((call) => call.operation)).toEqual(['respond', 'decide', 'respond']);
    expect(span('/conch')).toEqual({ outcome: 'ok', use: 'covered' });
    expect(chatSpan().attributes['use']).toBe('counted');
    expect(usesLeft('text')).toBe(99);
  });

  it('holds a separate image Use for an image Command, which counts once it asks for the image', async () => {
    respond = (request) =>
      answered(request)
        ? textResponse('Here you go!')
        : toolCalls(['imagine', { prompt: 'a frog' }]);

    await replyToMessage(mention, options());

    expect(openai.calls.map((call) => call.operation)).toEqual([
      'respond',
      'generateImage',
      'respond',
    ]);
    expect(span('/imagine')).toEqual({ outcome: 'ok', use: 'counted' });
    expect(usesLeft('image')).toBe(49);
    expect(usesLeft('text')).toBe(99);
  });

  it('refunds the image Use when the image Command fails before asking for the image', async () => {
    respond = (request) =>
      answered(request)
        ? textResponse('Attach an image first')
        : toolCalls(['edit', { prompt: 'add a hat' }]);

    await replyToMessage(mention, options());

    expect(requests()[1]!.input.at(-1)).toEqual({
      type: 'function_call_output',
      call_id: 'call_0',
      output: 'Error: Upload a PNG, JPEG, or WebP image to edit.',
    });
    expect(openai.calls.map((call) => call.operation)).toEqual(['respond', 'respond']);
    expect(span('/edit')).toEqual({ outcome: 'command_error', use: 'refunded' });
    expect(usesLeft('image')).toBe(50);
  });

  it('tells the model why, over the image limit, without asking for the image', async () => {
    for (let i = 0; i < 50; i++) usage.hold('image', kyle.id);
    respond = (request) =>
      answered(request)
        ? textResponse('You are out of images')
        : toolCalls(['imagine', { prompt: 'a frog' }]);

    await replyToMessage(mention, options());

    expect(requests()[1]!.input.at(-1)).toEqual({
      type: 'function_call_output',
      call_id: 'call_0',
      output: "Error: You've used all 50 of your images for today. Try again in 24h 0m.",
    });
    expect(openai.calls.map((call) => call.operation)).toEqual(['respond', 'respond']);
    expect(span('/imagine')).toBeUndefined();
    expect(sentReply().content).toBe('You are out of images\n-# used /imagine');
  });

  it('logs a Command that crashes once, as a failed Command, and tells the model it failed', async () => {
    const crashing: SlashCommand = {
      ...conchCommand,
      async execute() {
        throw new Error('boom');
      },
    };
    respond = (request) =>
      answered(request)
        ? textResponse('The conch is broken')
        : toolCalls(['conch', { question: 'Is Overwatch good?' }]);

    await replyToMessage(
      mention,
      options({ runner: createRunner(env, usage, { commands: [crashing] }) }),
    );

    expect(console.error).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        message: 'Command failed',
        command: '/conch',
        userId: '200',
        guildId: '1',
        error: expect.objectContaining({ message: 'boom' }),
      }),
    );
    expect(requests()[1]!.input.at(-1)).toMatchObject({ output: 'Error: the command failed.' });
    expect(span('/conch')).toEqual({ outcome: 'error', use: 'covered' });
  });
});

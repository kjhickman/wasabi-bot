import {
  InteractionResponseType,
  MessageFlags,
  type APIUser,
  type GatewayMessageCreateDispatchData,
} from 'discord-api-types/v10';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { addressesBot, replyToMessage } from '../src/chat/index.ts';
import { radio } from '../src/commands/radio.ts';
import type { CommandEnv } from '../src/env.ts';
import { createOpenAI, type OpenAIClient } from '../src/openai.ts';
import { takeUsage } from '../src/usage.ts';
import { chooseArgs, snowflake } from './fixtures/builders.ts';
import { spans } from './fixtures/cloudflare-workers.ts';
import { sqlStorage } from './fixtures/sql.ts';

const BOT_ID = '100';
const token = 'bot-token';
const env = {} as CommandEnv;
const bot = { id: BOT_ID, username: 'wasabibot', global_name: 'WasabiBot' } as APIUser;
const kyle = { id: '200', username: 'kyle', global_name: 'Kyle' };
const sam = { id: '300', username: 'sam', global_name: null };

const mention = {
  id: '9',
  guild_id: '1',
  channel_id: '42',
  author: kyle,
  content: `<@${BOT_ID}> what should we play?`,
  mentions: [bot],
} as unknown as GatewayMessageCreateDispatchData;

interface OpenAIRequest {
  input: { type?: string; call_id?: string; output?: string }[];
  tools: { type: string; name?: string }[];
  tool_choice: string;
}

const fetchMock = vi.fn<typeof fetch>();
let sql: SqlStorage;
let historyResponse: Response;
let provider: (request: OpenAIRequest) => Response;
let openai: OpenAIClient | undefined;

function openaiText(text: string) {
  return Response.json({
    object: 'response',
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }],
  });
}

function openaiCalls(...calls: [name: string, args: object][]) {
  return Response.json({
    object: 'response',
    output: calls.map(([name, args], i) => ({
      type: 'function_call',
      id: `fc_${i}`,
      call_id: `call_${i}`,
      name,
      arguments: JSON.stringify(args),
      status: 'completed',
    })),
  });
}

function calls(path: string) {
  return fetchMock.mock.calls.filter(([url]) => String(url).includes(path));
}

function openaiRequests(): OpenAIRequest[] {
  return calls('/v1/responses').map(([, init]) => JSON.parse(init!.body as string));
}

function sentForm() {
  const [post] = calls('/channels/42/messages').filter(([, init]) => init?.method === 'POST');
  return post![1]!.body as FormData;
}

function sentReply() {
  return JSON.parse(sentForm().get('payload_json') as string);
}

beforeEach(() => {
  fetchMock.mockReset();
  sql = sqlStorage();
  spans.length = 0;
  historyResponse = Response.json([]);
  provider = () => openaiText('Halo!');
  fetchMock.mockImplementation(async (url, init) => {
    const path = String(url);
    if (path.endsWith('/typing')) return new Response(null, { status: 204 });
    if (path.startsWith('https://cdn.discordapp.com/')) {
      return new Response(new Uint8Array([137, 80, 78, 71]));
    }
    if (path.includes('/messages?')) return historyResponse;
    if (path.endsWith('/v1/responses')) return provider(JSON.parse(init!.body as string));
    if (path.endsWith('/v1/images/generations')) {
      return Response.json({ created: 0, data: [{ b64_json: btoa('png') }] });
    }
    if (path.endsWith('/v1/decisions')) {
      return Response.json({ answers: [{ type: 'choice', choice: 'yes' }] });
    }
    return Response.json({ id: 'reply' });
  });
  vi.stubGlobal('fetch', fetchMock);
  openai = createOpenAI({ OPENAI_API_KEY: 'test-key' });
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
  it('sends recent history to OpenAI in order and replies to the mention', async () => {
    historyResponse = Response.json([
      { author: bot, content: 'Hi Sam!', mentions: [] },
      { author: sam, content: `hey <@${BOT_ID}> and <@${kyle.id}>`, mentions: [bot, kyle] },
      { author: kyle, content: '', mentions: [] },
    ]);

    await replyToMessage(mention, { bot, token, env, sql, openai });

    const history = new URL(String(calls('/messages?')[0]![0]));
    expect(history.pathname).toBe('/api/v10/channels/42/messages');
    expect(history.searchParams.get('before')).toBe('9');
    expect(calls('/channels/42/typing')).toHaveLength(1);
    const [request] = openaiRequests();
    expect(request!.input).toEqual([
      { role: 'user', content: 'sam: hey @WasabiBot and @Kyle' },
      { role: 'assistant', content: 'Hi Sam!' },
      { role: 'user', content: 'Kyle: @WasabiBot what should we play?' },
    ]);
    expect(request!.tools.map((tool) => tool.name ?? tool.type)).toEqual(
      expect.arrayContaining(['choose', 'radio_search', 'web_search', 'code_interpreter']),
    );
    expect((request as unknown as { instructions: string }).instructions).toContain(
      'You are WasabiBot, a bot chatting in a Discord channel',
    );
    expect(sentReply()).toEqual({
      content: 'Halo!',
      message_reference: { message_id: '9', fail_if_not_exists: false },
      allowed_mentions: { parse: [], replied_user: true },
      flags: MessageFlags.SuppressEmbeds,
      attachments: [],
    });
  });

  it('answers a DM that does not mention the bot with a plain message', async () => {
    const dm = { ...mention, guild_id: undefined, content: 'what should we play?', mentions: [] };

    await replyToMessage(dm as unknown as GatewayMessageCreateDispatchData, {
      bot,
      token,
      env,
      sql,
      openai,
    });

    const [request] = openaiRequests();
    expect(request!.input).toEqual([{ role: 'user', content: 'Kyle: what should we play?' }]);
    const { instructions } = request as unknown as { instructions: string };
    expect(instructions).toContain('You are WasabiBot, a bot chatting in a Discord DM');
    expect(instructions).not.toContain('server');
    expect(sentReply()).toEqual({
      content: 'Halo!',
      allowed_mentions: { parse: [], replied_user: true },
      flags: MessageFlags.SuppressEmbeds,
      attachments: [],
    });
  });

  it('counts each reply toward the daily limit, except ones that fail', async () => {
    const requests = () => sql.exec("SELECT user_id FROM usage WHERE kind = 'text'").toArray();

    await replyToMessage(mention, { bot, token, env, sql, openai });
    provider = () => new Response('Unauthorized', { status: 401 });
    await replyToMessage(mention, { bot, token, env, sql, openai });

    expect(requests()).toEqual([{ user_id: kyle.id }]);
  });

  it('refuses to reply over the daily limit without calling OpenAI', async () => {
    for (let i = 0; i < 100; i++) takeUsage(sql, 'text', kyle.id);

    await replyToMessage(mention, { bot, token, env, sql, openai });

    expect(openaiRequests()).toHaveLength(0);
    expect(sentReply().content).toMatch(
      /^You've used all 100 of your requests for today\. Try again in /,
    );
  });

  it('still replies from the mention alone when history cannot be read', async () => {
    historyResponse = new Response('Missing Access', { status: 403 });

    await replyToMessage(mention, { bot, token, env, sql, openai });

    expect(openaiRequests()[0]!.input).toEqual([
      { role: 'user', content: 'Kyle: @WasabiBot what should we play?' },
    ]);
    expect(sentReply().content).toBe('Halo!');
  });

  it('cuts replies down to Discord’s 2,000-character limit', async () => {
    provider = () => openaiText('a'.repeat(2_500));

    await replyToMessage(mention, { bot, token, env, sql, openai });

    expect(sentReply().content).toBe(`${'a'.repeat(1_999)}…`);
  });

  it('runs every command the model calls and notes them under the reply', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.9);
    provider = (request) =>
      request.input.some((item) => item.type === 'function_call_output')
        ? openaiText('Go with Overwatch, and the conch agrees!')
        : openaiCalls(['choose', chooseArgs], ['conch', { question: 'Is Overwatch good?' }]);

    await replyToMessage(mention, { bot, token, env, sql, openai });

    const requests = openaiRequests();
    expect(requests).toHaveLength(2);
    expect(requests[1]!.input.slice(-4)).toMatchObject([
      { type: 'function_call', call_id: 'call_0' },
      { type: 'function_call', call_id: 'call_1' },
      {
        type: 'function_call_output',
        call_id: 'call_0',
        output: 'Choosing between: WoW, Overwatch\nI choose **Overwatch**!',
      },
      { type: 'function_call_output', call_id: 'call_1', output: 'Yes' },
    ]);
    expect(calls('/channels/42/typing')).toHaveLength(2);
    expect(sentReply().content).toBe(
      'Go with Overwatch, and the conch agrees!\n-# used /choose, /conch',
    );
  });

  it('sends a command’s result as the reply, without asking OpenAI again, when the model says to', async () => {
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
    provider = () => openaiCalls(['choose', { ...chooseArgs, reply_with_result: true }]);

    await replyToMessage(mention, { bot, token, env, sql, openai });

    expect(openaiRequests()).toHaveLength(1);
    expect(sentReply().content).toBe(
      'Choosing between: WoW, Overwatch\nI choose **Overwatch**!\n-# used /choose',
    );
    expect(typedBeforeReply).toBe(typing);
  });

  it('sends an image a command makes as the reply when the model says to', async () => {
    provider = () =>
      openaiCalls(['imagine', { prompt: 'a frog in a hat', reply_with_result: true }]);

    await replyToMessage(mention, { bot, token, env, sql, openai });

    expect(openaiRequests()).toHaveLength(1);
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
  ] as [string, [string, object][]][])('asks OpenAI again when %s', async (_, round) => {
    const otherwise = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url, init) =>
      String(url).includes('radio-browser.info') ? Response.json([]) : otherwise(url, init),
    );
    provider = (request) =>
      request.input.some((item) => item.type === 'function_call_output')
        ? openaiText('Done')
        : openaiCalls(...round);

    await replyToMessage(mention, { bot, token, env, sql, openai });

    expect(openaiRequests()).toHaveLength(2);
    expect(sentReply().content).toMatch(/^Done/);
  });

  it('searches for a station, then plays its pick in the server it was asked in', async () => {
    const rock = {
      stationuuid: 'rock-1',
      name: 'Classic Rock 109',
      codec: 'MP3',
      bitrate: 128,
      countrycode: 'US',
      tags: 'classic rock',
      votes: 5_000,
      clickcount: 80,
    };
    const otherwise = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url, init) =>
      String(url).includes('radio-browser.info') ? Response.json([rock]) : otherwise(url, init),
    );
    const execute = vi.spyOn(radio, 'execute').mockResolvedValue({
      type: InteractionResponseType.ChannelMessageWithSource,
      data: { content: 'Playing **Classic Rock 109** in <#400>.' },
    });
    const rounds = [
      () => openaiCalls(['radio_search', { query: 'classic rock' }]),
      () => openaiCalls(['radio_play', { station: 'rock-1' }]),
      () => openaiText('Cranking up Classic Rock 109!'),
    ];
    provider = () => rounds.shift()!();

    await replyToMessage(
      { ...mention, content: `<@${BOT_ID}> find me a good classic rock station` },
      { bot, token, env, sql, openai },
    );

    const [, second] = openaiRequests();
    expect(JSON.parse(second!.input.at(-1)!.output!)).toEqual([
      expect.objectContaining({ id: 'rock-1', name: 'Classic Rock 109', votes: 5_000 }),
    ]);
    expect(execute).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        name: 'radio',
        options: [
          expect.objectContaining({
            name: 'play',
            options: [expect.objectContaining({ value: 'rock-1' })],
          }),
        ],
      }),
      { env, signal: expect.any(AbortSignal), guildId: '1', userId: '200' },
    );
    expect(sentReply().content).toBe('Cranking up Classic Rock 109!\n-# used /radio play');
  });

  it('attaches images that commands make to the reply', async () => {
    provider = (request) =>
      request.input.some((item) => item.type === 'function_call_output')
        ? openaiText('Here you go!')
        : openaiCalls(['imagine', { prompt: 'a frog in a hat' }]);

    await replyToMessage(mention, { bot, token, env, sql, openai });

    const [, second] = openaiRequests();
    expect(second!.input.at(-1)).toEqual({
      type: 'function_call_output',
      call_id: 'call_0',
      output: '> a frog in a hat\nThe image is attached to your reply.',
    });
    expect(sentReply()).toMatchObject({
      content: 'Here you go!\n-# used /imagine',
      attachments: [{ id: 0, filename: 'image.png' }],
    });
    const file = sentForm().get('files[0]') as File;
    expect(file.type).toBe('image/png');
    expect(await file.text()).toBe('png');
  });

  it("replies with the command's result when the model adds no text after it", async () => {
    vi.spyOn(radio, 'execute').mockResolvedValue({
      type: InteractionResponseType.ChannelMessageWithSource,
      data: { content: 'Playing **Classic Rock 109** in <#400>.' },
    });
    provider = (request) =>
      request.input.some((item) => item.type === 'function_call_output')
        ? openaiText('')
        : openaiCalls(['radio_play', { station: 'rock-1' }]);

    await replyToMessage(mention, { bot, token, env, sql, openai });

    expect(sentReply().content).toBe(
      'Playing **Classic Rock 109** in <#400>.\n-# used /radio play',
    );
    expect(console.error).not.toHaveBeenCalled();
  });

  it('still sends images when the model adds no text', async () => {
    provider = (request) =>
      request.input.some((item) => item.type === 'function_call_output')
        ? openaiText('  ')
        : openaiCalls(['imagine', { prompt: 'a frog in a hat' }]);

    await replyToMessage(mention, { bot, token, env, sql, openai });

    expect(sentReply()).toMatchObject({
      content: '-# used /imagine',
      attachments: [{ id: 0, filename: 'image.png' }],
    });
  });

  it('logs what OpenAI returned when there is nothing to send', async () => {
    provider = () =>
      Response.json({
        object: 'response',
        status: 'incomplete',
        incomplete_details: { reason: 'max_output_tokens' },
        output: [{ type: 'code_interpreter_call', id: 'ci_0', code: 'import PIL', outputs: null }],
      });

    await replyToMessage(mention, { bot, token, env, sql, openai });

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
    expect(sentReply().content).toBe(
      "Sorry, I couldn't come up with a reply. Try again in a moment.",
    );
  });

  it('answers from a web search in one round', async () => {
    const search = {
      type: 'web_search_call',
      id: 'ws_0',
      status: 'completed',
      action: { type: 'search', query: 'overwatch patch notes' },
    };
    const answer = 'A new hero dropped ([blizzard.com](https://blizzard.com/news))';
    provider = () =>
      Response.json({
        object: 'response',
        output: [
          search,
          { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: answer }] },
        ],
      });

    await replyToMessage(mention, { bot, token, env, sql, openai });

    expect(openaiRequests()).toHaveLength(1);
    expect(sentReply().content).toBe(answer);
  });

  it('keeps hosted tool calls in context when the model also runs a command', async () => {
    const search = {
      type: 'web_search_call',
      id: 'ws_0',
      status: 'completed',
      action: { type: 'search', query: 'best game right now' },
    };
    provider = (request) => {
      if (request.input.some((item) => item.type === 'function_call_output')) {
        return openaiText('Overwatch it is');
      }
      return Response.json({
        object: 'response',
        output: [
          search,
          {
            type: 'function_call',
            id: 'fc_0',
            call_id: 'call_0',
            name: 'choose',
            arguments: JSON.stringify(chooseArgs),
            status: 'completed',
          },
        ],
      });
    };

    await replyToMessage(mention, { bot, token, env, sql, openai });

    expect(openaiRequests()[1]!.input.slice(-3)).toMatchObject([
      search,
      { type: 'function_call', call_id: 'call_0' },
      { type: 'function_call_output', call_id: 'call_0' },
    ]);
    expect(sentReply().content).toBe('Overwatch it is\n-# used /choose');
  });

  it('makes the model answer after 3 rounds of commands', async () => {
    provider = (request) =>
      request.tool_choice === 'none'
        ? openaiText('Out of ideas')
        : openaiCalls(['choose', chooseArgs]);

    await replyToMessage(mention, { bot, token, env, sql, openai });

    expect(openaiRequests().map((request) => request.tool_choice)).toEqual([
      'auto',
      'auto',
      'auto',
      'none',
    ]);
    expect(sentReply().content).toBe('Out of ideas\n-# used /choose');
  });

  it('keeps the command note when cutting a long reply down', async () => {
    provider = (request) =>
      request.input.some((item) => item.type === 'function_call_output')
        ? openaiText('a'.repeat(2_500))
        : openaiCalls(['choose', chooseArgs]);

    await replyToMessage(mention, { bot, token, env, sql, openai });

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
      provider = (request) => {
        if (JSON.stringify(request.input).includes('input_image')) {
          return openaiText('Me when the build passes');
        }
        return request.input.some((item) => item.type === 'function_call_output')
          ? openaiText('Me when the build passes')
          : openaiCalls(['caption', {}]);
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
          author: sam,
          content: 'notes',
          mentions: [],
          attachments: [attachment('doc', 'text/plain')],
        },
        { author: sam, content: '', mentions: [], attachments: [attachment('new')] },
        { author: kyle, content: '', mentions: [], attachments: [attachment('old')] },
      ]);

      await replyToMessage(captionThis(extra), { bot, token, env, sql, openai });

      expect(downloads()).toEqual([`https://cdn.discordapp.com/attachments/42/${id}/${id}.png`]);
      expect(openaiRequests()[2]!.input.at(-1)).toMatchObject({
        type: 'function_call_output',
        output: 'Me when the build passes',
      });
      expect(sentReply()).toMatchObject({
        content: 'Me when the build passes\n-# used /caption',
        attachments: [],
      });
      expect(sentForm().has('files[0]')).toBe(false);
    });

    it('tells the model when there is no image to caption', async () => {
      await replyToMessage(captionThis(), { bot, token, env, sql, openai });

      expect(downloads()).toEqual([]);
      expect(openaiRequests()[1]!.input.at(-1)).toMatchObject({
        type: 'function_call_output',
        output: 'Error: Upload a PNG, JPEG, WebP, or GIF image to caption.',
      });
    });
  });

  it('gives up and apologizes when the reply runs out of time', async () => {
    const deadline = new AbortController();
    const respond = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url, init) => {
      if (!String(url).endsWith('/v1/responses')) return respond(url, init);
      return new Promise((_resolve, reject) => {
        const signal = init!.signal!;
        if (signal.aborted) return reject(signal.reason);
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    });

    const reply = replyToMessage(mention, {
      bot,
      token,
      env,
      sql,
      openai,
      signal: deadline.signal,
    });
    await vi.waitFor(() => expect(openaiRequests()).toHaveLength(1));
    deadline.abort();
    await reply;

    expect(sentReply().content).toBe(
      "Sorry, I couldn't come up with a reply. Try again in a moment.",
    );
  });

  it('apologizes when OpenAI rejects the request', async () => {
    provider = () => new Response('Unauthorized', { status: 401 });

    await replyToMessage(mention, { bot, token, env, sql, openai });

    expect(sentReply().content).toBe(
      "Sorry, I couldn't come up with a reply. Try again in a moment.",
    );
    expect(console.error).toHaveBeenCalled();
    expect(spans[0]!.attributes['outcome']).toBe('error');
  });

  it("says it isn't set up when there is no API key", async () => {
    await replyToMessage(mention, { bot, token, env, sql, openai: undefined });

    expect(sentReply().content).toBe("That isn't set up yet.");
    expect(calls('/messages?')).toEqual([]);
    expect(spans[0]!.attributes['outcome']).toBe('not_set_up');
  });

  it('traces the reply, including how old the message was when it arrived', async () => {
    await replyToMessage(
      { ...mention, id: snowflake(Date.now() - 2_000) },
      { bot, token, env, sql, openai },
    );

    expect(spans.map((span) => span.name)).toEqual(['chat', 'openai.response']);
    expect(spans[0]!.attributes).toEqual({
      messageId: expect.any(String),
      channelId: '42',
      guildId: '1',
      userId: '200',
      dm: false,
      ageMs: expect.any(Number),
      history: 0,
      image: false,
      outcome: 'ok',
    });
    expect(spans[0]!.attributes['ageMs']).toBeGreaterThanOrEqual(2_000);
  });
});

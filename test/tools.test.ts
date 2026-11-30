import {
  ApplicationCommandOptionType,
  ApplicationCommandType,
  InteractionResponseType,
  type RESTPostAPIChatInputApplicationCommandsJSONBody,
} from 'discord-api-types/v10';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { radio } from '../src/commands/radio.ts';
import { createRunner } from '../src/commands/runner.ts';
import {
  commandTools,
  offers,
  runCommandTool,
  runTool,
  type ToolContext,
} from '../src/chat/tools.ts';
import type { CommandEnv } from '../src/env.ts';
import { createUsage } from '../src/usage.ts';
import { chooseArgs } from './fixtures/builders.ts';
import { fakeOpenAI, textResponse } from './fixtures/openai.ts';
import { sqlStorage } from './fixtures/sql.ts';

const env = {} as CommandEnv;
const signal = new AbortController().signal;
const replyFlag = { type: 'boolean', description: expect.any(String) };
let openai: ReturnType<typeof fakeOpenAI>;
let context: ToolContext;
function definition(extra: object) {
  return {
    name: 'test',
    description: 'A test command.',
    type: ApplicationCommandType.ChatInput,
    ...extra,
  } as RESTPostAPIChatInputApplicationCommandsJSONBody;
}

// A Chat Reply's context, holding its text Use with the model provider answering from `fake`.
function chatReply(fake = fakeOpenAI()): ToolContext {
  openai = fake;
  const usage = createUsage(sqlStorage(), openai);
  const hold = usage.hold('text', '200');
  if (!hold.ok) throw new Error(hold.reason);
  return { runner: createRunner(env, usage), use: hold.use, userId: '200', signal };
}

beforeEach(() => {
  context = chatReply();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('commandTools', () => {
  it('offers every command as a tool, and each /radio subcommand as its own', () => {
    expect(commandTools.map((tool) => tool.name)).toEqual([
      'conch',
      'choose',
      'caption',
      'imagine',
      'edit',
      'flip',
      'radio_play',
      'radio_stop',
      'help',
    ]);
  });

  it('builds a subcommand’s tool from its own description and options', () => {
    expect(
      offers(
        definition({
          options: [
            {
              type: ApplicationCommandOptionType.Subcommand,
              name: 'add',
              description: 'Add a thing.',
              options: [
                {
                  type: ApplicationCommandOptionType.String,
                  name: 'what',
                  description: 'What to add',
                  required: true,
                },
              ],
            },
            {
              type: ApplicationCommandOptionType.Subcommand,
              name: 'clear',
              description: 'Clear it.',
            },
          ],
        }),
      ).map((entry) => entry.tool),
    ).toEqual([
      expect.objectContaining({
        name: 'test_add',
        description: 'Add a thing.',
        parameters: expect.objectContaining({
          properties: {
            what: { type: 'string', description: 'What to add' },
            reply_with_result: replyFlag,
          },
        }),
      }),
      expect.objectContaining({ name: 'test_clear', description: 'Clear it.' }),
    ]);
  });

  it('leaves image options out of the schema and describes where the image comes from', () => {
    expect(commandTools.find((tool) => tool.name === 'edit')).toEqual({
      type: 'function',
      name: 'edit',
      description:
        'Change an image based on a description. It uses the image attached to the last message, else the one on the message it replies to, else the most recent image in the channel.',
      strict: true,
      parameters: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'How to change the image' },
          reply_with_result: replyFlag,
        },
        required: ['prompt', 'reply_with_result'],
        additionalProperties: false,
      },
    });
  });

  it('maps choices and number limits, and allows null for optional options', () => {
    const [entry] = offers(
      definition({
        options: [
          {
            type: ApplicationCommandOptionType.Integer,
            name: 'sides',
            description: 'Sides',
            required: true,
            min_value: 2,
            max_value: 100,
          },
          {
            type: ApplicationCommandOptionType.String,
            name: 'color',
            description: 'Color',
            choices: [
              { name: 'Red', value: 'red' },
              { name: 'Blue', value: 'blue' },
            ],
          },
          { type: ApplicationCommandOptionType.Boolean, name: 'secret', description: 'Secret' },
        ],
      }),
    );

    expect(entry!.tool.parameters).toEqual({
      type: 'object',
      properties: {
        sides: { type: 'integer', description: 'Sides', minimum: 2, maximum: 100 },
        color: { type: ['string', 'null'], description: 'Color', enum: ['red', 'blue', null] },
        secret: { type: ['boolean', 'null'], description: 'Secret' },
        reply_with_result: replyFlag,
      },
      required: ['sides', 'color', 'secret', 'reply_with_result'],
      additionalProperties: false,
    });
  });

  it.each([
    ['is limited to some members', { default_member_permissions: '0' }],
    [
      'takes a user',
      { options: [{ type: ApplicationCommandOptionType.User, name: 'who', description: 'Who' }] },
    ],
    [
      'has subcommand groups',
      {
        options: [
          { type: ApplicationCommandOptionType.SubcommandGroup, name: 'tags', description: 'Tags' },
        ],
      },
    ],
  ])('leaves out a command that %s', (_, extra) => {
    expect(offers(definition(extra))).toEqual([]);
  });
});

describe('runCommandTool', () => {
  it('runs the command with the arguments that are not null', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.9);

    expect(await runCommandTool('choose', JSON.stringify(chooseArgs), context)).toEqual({
      output: 'Choosing between: WoW, Overwatch\nI choose **Overwatch**!',
      files: [],
    });
  });

  it('runs a subcommand for the server the conversation is in', async () => {
    const execute = vi.spyOn(radio, 'execute').mockResolvedValue({
      type: InteractionResponseType.ChannelMessageWithSource,
      data: { content: 'Playing **Classic Rock 109** in <#400>.' },
    });

    const result = await runCommandTool('radio_play', JSON.stringify({ station: 'classic rock' }), {
      ...context,
      guildId: '300',
    });

    expect(result).toEqual({ output: 'Playing **Classic Rock 109** in <#400>.', files: [] });
    expect(execute).toHaveBeenCalledExactlyOnceWith(
      {
        id: '0',
        type: ApplicationCommandType.ChatInput,
        name: 'radio',
        options: [
          {
            type: ApplicationCommandOptionType.Subcommand,
            name: 'play',
            options: [
              { name: 'station', type: ApplicationCommandOptionType.String, value: 'classic rock' },
            ],
          },
        ],
      },
      { env, signal, guildId: '300', userId: '200' },
    );
  });

  it('passes on the files a command makes and tells the model they are attached', async () => {
    const result = await runCommandTool('imagine', JSON.stringify({ prompt: 'a frog' }), context);

    expect(result).toEqual({
      output: '> a frog\nThe image is attached to your reply.',
      files: [expect.objectContaining({ name: 'image.png', type: 'image/png' })],
    });
    expect(await result.files[0]!.text()).toBe('image');
  });

  it('hands back the command’s own text as the reply when the model asks for it', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.9);

    expect(
      await runCommandTool(
        'choose',
        JSON.stringify({ ...chooseArgs, reply_with_result: true }),
        context,
      ),
    ).toEqual({
      output: 'Choosing between: WoW, Overwatch\nI choose **Overwatch**!',
      files: [],
      reply: 'Choosing between: WoW, Overwatch\nI choose **Overwatch**!',
    });
    expect(
      await runCommandTool(
        'imagine',
        JSON.stringify({ prompt: 'a frog', reply_with_result: true }),
        context,
      ),
    ).toEqual({
      output: '> a frog\nThe image is attached to your reply.',
      files: [expect.objectContaining({ name: 'image.png' })],
      reply: '> a frog',
    });
  });

  it.each([
    ['an unknown command', 'nope', '{}', 'Error: unknown command.'],
    [
      'a private error reply',
      'choose',
      JSON.stringify({ ...chooseArgs, option2: ' ' }),
      'Error: Give me at least 2 options to choose from.',
    ],
    [
      'text longer than Discord allows',
      'choose',
      JSON.stringify({ ...chooseArgs, option1: 'a'.repeat(101) }),
      'Error: option1 must be 1 to 100 characters long.',
    ],
  ])('returns an error for %s', async (_, name, args, expected) => {
    expect(await runCommandTool(name, args, context)).toEqual({
      output: expected,
      files: [],
    });
  });

  it.each([
    ['invalid JSON', 'choose', '/choose', '{'],
    ['null arguments', 'choose', '/choose', 'null'],
    ['null arguments to a command without options', 'flip', '/flip', 'null'],
    ['null arguments to a subcommand', 'radio_stop', '/radio stop', 'null'],
  ])('fails only this tool call, and logs it once, for %s', async (_, name, command, args) => {
    expect(await runCommandTool(name, args, { ...context, guildId: '300' })).toEqual({
      output: 'Error: the command failed.',
      files: [],
    });
    expect(console.error).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        message: 'Command failed',
        command,
        userId: '200',
        guildId: '300',
        error: expect.objectContaining({ name: expect.stringMatching(/Error$/) }),
        input: args,
      }),
    );
  });

  it('fills attachment options with the conversation’s image, and keeps captions text-only', async () => {
    const image = {
      id: '700',
      filename: 'cat.png',
      content_type: 'image/png',
      size: 4,
      url: 'https://cdn.discordapp.com/attachments/42/700/cat.png',
      proxy_url: 'https://media.discordapp.net/attachments/42/700/cat.png',
    };
    vi.stubGlobal('fetch', async () => new Response(new Uint8Array([137, 80, 78, 71])));
    context = chatReply(fakeOpenAI({ respond: () => textResponse('Me when the build passes') }));

    expect(await runCommandTool('caption', '{}', { ...context, image })).toEqual({
      output: 'Me when the build passes',
      files: [],
    });
    expect(JSON.stringify(openai.calls[0]!.body)).toContain(image.url);
  });
});

describe('runTool', () => {
  const ROCK = {
    stationuuid: 'rock-1',
    name: 'Classic Rock 109',
    codec: 'MP3',
    bitrate: 128,
    countrycode: 'US',
    tags: 'classic rock,rock',
    votes: 5_000,
    clickcount: 80,
  };
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    fetchMock.mockReset().mockImplementation(async () => Response.json([ROCK]));
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('searches radio stations for the model', async () => {
    const { output, files } = await runTool(
      'radio_search',
      JSON.stringify({ query: ' classic rock ' }),
      context,
    );

    expect(JSON.parse(output)).toEqual([
      {
        id: 'rock-1',
        name: 'Classic Rock 109',
        country: 'US',
        quality: 'MP3 128 kbps',
        tags: ['classic rock', 'rock'],
        votes: 5_000,
      },
    ]);
    expect(files).toEqual([]);
    expect(new URL(String(fetchMock.mock.calls[0]![0])).searchParams.get('name')).toBe(
      'classic rock',
    );
  });

  it('says when no station matches', async () => {
    fetchMock.mockImplementation(async () => Response.json([]));

    expect(
      await runTool('radio_search', JSON.stringify({ query: 'polka metal' }), context),
    ).toEqual({ output: 'No stations matched "polka metal".', files: [] });
  });

  it('reports a search that fails', async () => {
    fetchMock.mockImplementation(async () => new Response('Down', { status: 502 }));

    expect(await runTool('radio_search', JSON.stringify({ query: 'jazz' }), context)).toEqual({
      output: 'Error: the station search failed.',
      files: [],
    });
    expect(console.error).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Chat radio search failed',
        error: expect.objectContaining({ message: 'Radio Browser returned HTTP 502' }),
      }),
    );
  });
});

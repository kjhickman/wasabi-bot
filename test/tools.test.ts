import {
  ApplicationCommandOptionType,
  ApplicationCommandType,
  type RESTPostAPIChatInputApplicationCommandsJSONBody,
} from 'discord-api-types/v10';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { createChatTools, type ToolContext } from '../src/chat/tools.ts';
import type { SlashCommand } from '../src/commands/command.ts';
import { commands } from '../src/commands/index.ts';
import { createRunner } from '../src/commands/runner.ts';
import type { CommandEnv } from '../src/env.ts';
import { createUsage } from '../src/usage.ts';
import { chooseArgs } from './fixtures/builders.ts';
import { fakeOpenAI } from './fixtures/openai.ts';
import { sqlStorage } from './fixtures/sql.ts';

const env = {} as CommandEnv;
const signal = new AbortController().signal;
const replyFlag = { type: 'boolean', description: expect.any(String) };
let context: ToolContext;
let endChatReply: () => void;

function command(extra: object): SlashCommand {
  return {
    definition: {
      name: 'test',
      description: 'A test command.',
      type: ApplicationCommandType.ChatInput,
      ...extra,
    } as RESTPostAPIChatInputApplicationCommandsJSONBody,
    execute: () => ({ content: 'ok' }),
  };
}

function commandToolsFor(list: readonly SlashCommand[]) {
  return createChatTools(list).tools.filter((tool) => tool.name !== 'radio_search');
}

function chatReply() {
  const usage = createUsage(sqlStorage(), fakeOpenAI());
  return new Promise<ToolContext>((resolve, reject) => {
    usage
      .withUse('text', '200', (use) => {
        resolve({ runner: createRunner(env, usage), use, userId: '200', signal });
        return new Promise<void>((end) => (endChatReply = end));
      })
      .then((held) => held.ok || reject(new Error(held.reason)), reject);
  });
}

beforeEach(async () => {
  context = await chatReply();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  endChatReply();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('createChatTools', () => {
  it('offers every command, each /radio subcommand, and radio_search', () => {
    expect(createChatTools(commands).tools.map((tool) => tool.name)).toEqual([
      'conch',
      'choose',
      'caption',
      'imagine',
      'edit',
      'flip',
      'roll',
      'radio_play',
      'radio_stop',
      'help',
      'radio_search',
    ]);
  });

  it('builds a subcommand’s tool from its own description and options', () => {
    expect(
      commandToolsFor([
        command({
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
      ]),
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
    expect(commandToolsFor(commands).find((tool) => tool.name === 'edit')).toEqual({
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
    const [tool] = commandToolsFor([
      command({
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
    ]);

    expect(tool!.parameters).toEqual({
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
    expect(commandToolsFor([command(extra)])).toEqual([]);
  });
});

describe('running tools', () => {
  const chatTools = createChatTools(commands);

  it.each([
    ['an unknown command', 'nope', '{}', 'Error: unknown command.'],
    [
      'a private error reply',
      'choose',
      JSON.stringify({ ...chooseArgs, option2: ' ' }),
      'Error: Give me at least 2 options to choose from.',
    ],
    [
      'text longer than Discord allows, which the model provider’s strict schemas don’t enforce',
      'choose',
      JSON.stringify({ ...chooseArgs, option1: 'a'.repeat(101) }),
      'Error: option1 must be 1 to 100 characters long.',
    ],
    [
      'a number outside its limits, which the model provider’s strict schemas don’t enforce',
      'choose',
      JSON.stringify({ ...chooseArgs, count: 7 }),
      'Error: count must be 1 to 6.',
    ],
    [
      'a count with too few options to pick from',
      'choose',
      JSON.stringify({ ...chooseArgs, count: 3 }),
      'Error: Give me at least 3 options to choose 3 from.',
    ],
  ])('returns an error for %s', async (_, name, args, expected) => {
    expect(await chatTools.run(name, args, context)).toEqual({
      output: expected,
      files: [],
    });
  });

  it('picks several options when chat passes a count', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);

    expect(
      await chatTools.run(
        'choose',
        JSON.stringify({ ...chooseArgs, option3: 'Halo', count: 2 }),
        context,
      ),
    ).toEqual({
      output: 'Choosing 2 between: WoW, Overwatch, Halo\nI choose **WoW** and **Overwatch**!',
      files: [],
    });
  });

  it.each([
    ['invalid JSON', 'choose', '/choose', '{'],
    ['null arguments', 'choose', '/choose', 'null'],
    ['null arguments to a command without options', 'flip', '/flip', 'null'],
    ['null arguments to a subcommand', 'radio_stop', '/radio stop', 'null'],
  ])('fails only this tool call, and logs it once, for %s', async (_, name, commandName, args) => {
    expect(await chatTools.run(name, args, { ...context, guildId: '300' })).toEqual({
      output: 'Error: the command failed.',
      files: [],
    });
    expect(console.error).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        message: 'Command failed',
        command: commandName,
        userId: '200',
        guildId: '300',
        error: expect.objectContaining({ name: expect.stringMatching(/Error$/) }),
        input: args,
      }),
    );
  });

  describe('radio_search', () => {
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

    it('searches radio stations for the model', async () => {
      const { output, files } = await chatTools.run(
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
        await chatTools.run('radio_search', JSON.stringify({ query: 'polka metal' }), context),
      ).toEqual({ output: 'No stations matched "polka metal".', files: [] });
    });

    it('reports a search that fails', async () => {
      fetchMock.mockImplementation(async () => new Response('Down', { status: 502 }));

      expect(
        await chatTools.run('radio_search', JSON.stringify({ query: 'jazz' }), context),
      ).toEqual({ output: 'Error: the station search failed.', files: [] });
      expect(console.error).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Chat radio search failed',
          error: expect.objectContaining({ message: 'Radio Browser returned HTTP 502' }),
        }),
      );
    });
  });
});

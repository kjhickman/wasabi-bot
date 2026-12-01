import {
  ApplicationCommandType,
  InteractionResponseType,
  InteractionType,
  MessageFlags,
  type APIInteraction,
} from 'discord-api-types/v10';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { caption as captionCommand } from '../src/commands/caption.ts';
import type { MessageCommand, SlashCommand } from '../src/commands/command.ts';
import { conch as conchCommand } from '../src/commands/conch.ts';
import { mock as mockCommand } from '../src/commands/mock.ts';
import { createRunner, type CommandSet } from '../src/commands/runner.ts';
import type { CommandEnv } from '../src/env.ts';
import { handleInteraction } from '../src/gateway/interactions.ts';
import { ModerationBlockedError } from '../src/openai.ts';
import { createUsage, type Usage } from '../src/usage.ts';
import { snowflake } from './fixtures/builders.ts';
import { spans } from './fixtures/cloudflare-workers.ts';
import { fakeOpenAI } from './fixtures/openai.ts';
import { sqlStorage } from './fixtures/sql.ts';

const env = {} as CommandEnv;
const NO_MENTIONS = { parse: [] };
const fetchMock = vi.fn<typeof fetch>();
let sql: SqlStorage;
let openai: ReturnType<typeof fakeOpenAI>;
let usage: Usage;
let nextId = 0;

function interaction(user: object, data: object) {
  return {
    type: 2,
    id: snowflake(Date.now(), nextId++),
    application_id: '900',
    token: 'interaction-token',
    ...user,
    data: { type: 1, ...data },
  } as unknown as APIInteraction;
}

function conch(user: object) {
  return interaction(user, {
    name: 'conch',
    options: [{ type: 3, name: 'question', value: 'Is the sky blue?' }],
  });
}

function autocomplete(fields: object, data: object) {
  return {
    ...interaction(fields, data),
    type: InteractionType.ApplicationCommandAutocomplete,
  } as unknown as APIInteraction;
}

function imagine(prompt: string) {
  return interaction(
    { user: { id: '200' } },
    { name: 'imagine', options: [{ type: 3, name: 'prompt', value: prompt }] },
  );
}

function handle(command: APIInteraction, using = usage, registry?: CommandSet) {
  return handleInteraction(command, { sql, runner: createRunner(env, using, registry) });
}

function callbackCalls() {
  return fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/callback'));
}

function callbacks() {
  return callbackCalls().map(([, init]) => JSON.parse(init!.body as string));
}

function editRequests() {
  return fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/messages/%40original'));
}

function edits() {
  return editRequests().map(([, init]) =>
    init!.body instanceof FormData
      ? JSON.parse(init!.body.get('payload_json') as string)
      : JSON.parse(init!.body as string),
  );
}

function span(name: string) {
  return spans.find((span) => span.name === name)?.attributes;
}

beforeEach(() => {
  sql = sqlStorage();
  spans.length = 0;
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', fetchMock);
  openai = fakeOpenAI();
  usage = createUsage(sql, openai);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('counting Uses for Slash Commands', () => {
  it.each([
    ['in a server', { member: { user: { id: '200' } } }],
    ['in a DM', { user: { id: '200' } }],
  ])('counts a Command that asked the model provider %s', async (_, user) => {
    await handle(conch(user));

    expect(callbacks()).toEqual([
      {
        type: InteractionResponseType.ChannelMessageWithSource,
        data: { content: 'Yes', allowed_mentions: NO_MENTIONS },
      },
    ]);
    expect(openai.calls).toEqual([expect.objectContaining({ operation: 'decide' })]);
    expect(span('/conch')).toEqual({ outcome: 'ok', use: 'counted' });
  });

  it('counts a Command whose request the model provider failed', async () => {
    openai = fakeOpenAI({ decide: () => Promise.reject(new Error('500 Internal Server Error')) });

    await handle(conch({ user: { id: '200' } }), createUsage(sql, openai));

    expect(callbacks()).toEqual([
      {
        type: InteractionResponseType.ChannelMessageWithSource,
        data: { content: "The conch couldn't answer. Try again.", flags: MessageFlags.Ephemeral },
      },
    ]);
    expect(span('/conch')).toEqual({ outcome: 'command_error', use: 'counted' });
    expect(span('interaction /conch')).toMatchObject({ outcome: 'command_error' });
  });

  it('counts a Command whose prompt the model provider blocked', async () => {
    openai = fakeOpenAI({
      generateImage: () => Promise.reject(new ModerationBlockedError('blocked')),
    });

    await handle(imagine('a frog'), createUsage(sql, openai));

    expect(callbacks()).toEqual([
      { type: InteractionResponseType.DeferredChannelMessageWithSource },
    ]);
    expect(edits()).toEqual([
      {
        content: "OpenAI's safety filter blocked that. Try a different description.",
        allowed_mentions: NO_MENTIONS,
      },
    ]);
    expect(span('/imagine')).toEqual({ outcome: 'command_error', use: 'counted' });
  });

  it('counts a Command whose reply Discord refused', async () => {
    fetchMock.mockImplementation(async () => new Response('Unknown interaction', { status: 404 }));

    await handle(conch({ user: { id: '200' } }));

    expect(console.error).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        message: 'Discord refused the interaction reply',
        status: 404,
        body: 'Unknown interaction',
      }),
    );
    expect(span('/conch')).toEqual({ outcome: 'ok', use: 'counted' });
    expect(span('interaction /conch')).toMatchObject({ outcome: 'error' });
  });

  it('logs a refused reply even when its body can’t be read', async () => {
    fetchMock.mockImplementation(
      async () =>
        new Response(
          new ReadableStream({
            pull: (controller) => controller.error(new TypeError('Network connection lost')),
          }),
          { status: 404 },
        ),
    );

    await handle(conch({ user: { id: '200' } }));

    expect(console.error).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: 'Discord refused the interaction reply', status: 404 }),
    );
    expect(span('/conch')).toEqual({ outcome: 'ok', use: 'counted' });
    expect(span('interaction /conch')).toMatchObject({ outcome: 'error' });
  });

  it('counts a deferred Command whose reply never reached Discord', async () => {
    fetchMock.mockImplementation(async (url) => {
      if (String(url).endsWith('/callback')) return new Response(null, { status: 204 });
      throw new TypeError('Network connection lost');
    });

    await handle(imagine('a frog'));

    expect(console.error).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        message: 'Could not reach Discord with the interaction edit',
        error: expect.objectContaining({ message: 'Network connection lost' }),
      }),
    );
    expect(span('/imagine')).toEqual({ outcome: 'ok', use: 'counted' });
    expect(span('interaction /imagine')).toMatchObject({ outcome: 'error' });
  });

  it('refunds a Command that fails validation before asking the model provider', async () => {
    const blank = interaction(
      { user: { id: '200' } },
      { name: 'conch', options: [{ type: 3, name: 'question', value: ' ' }] },
    );

    await handle(blank);

    expect(callbacks()).toEqual([
      {
        type: InteractionResponseType.ChannelMessageWithSource,
        data: { content: 'Ask the conch a yes/no question.', flags: MessageFlags.Ephemeral },
      },
    ]);
    expect(openai.calls).toEqual([]);
    expect(span('/conch')).toEqual({ outcome: 'command_error', use: 'refunded' });
  });

  it('edits a deferred Command’s error into its public reply, since deferring fixed its visibility, and refunds it', async () => {
    await handle(interaction({ user: { id: '200' } }, { name: 'caption' }));

    expect(callbacks()).toEqual([
      { type: InteractionResponseType.DeferredChannelMessageWithSource },
    ]);
    expect(edits()).toEqual([
      {
        content: 'Upload a PNG, JPEG, WebP, or GIF image to caption.',
        allowed_mentions: NO_MENTIONS,
      },
    ]);
    expect(span('/caption')).toEqual({ outcome: 'command_error', use: 'refunded' });
  });
});

describe('refusing Slash Commands', () => {
  it('refuses privately over the User Limit without running the Command', async () => {
    for (let i = 0; i < 100; i++) usage.hold('text', '200');

    await handle(conch({ user: { id: '200' } }));

    expect(callbacks()).toEqual([
      {
        type: InteractionResponseType.ChannelMessageWithSource,
        data: {
          content: "You've used all 100 of your requests for today. Try again in 24h 0m.",
          flags: MessageFlags.Ephemeral,
        },
      },
    ]);
    expect(openai.calls).toEqual([]);
    expect(spans.map((span) => span.name)).toEqual(['interaction /conch']);
    expect(span('interaction /conch')).toMatchObject({ outcome: 'limited' });
  });

  it('refuses a deferred Command over the Shared Limit without "thinking" first', async () => {
    for (let i = 0; i < 50; i++) usage.hold('image', '300');
    for (let i = 0; i < 50; i++) usage.hold('image', '400');

    await handle(imagine('a frog'));

    expect(callbacks()).toEqual([
      {
        type: InteractionResponseType.ChannelMessageWithSource,
        data: {
          content: "I've used all 100 of my images for today across everyone. Try again in 24h 0m.",
          flags: MessageFlags.Ephemeral,
        },
      },
    ]);
    expect(edits()).toEqual([]);
    expect(openai.calls).toEqual([]);
    expect(spans.map((span) => span.name)).toEqual(['interaction /imagine']);
    expect(span('interaction /imagine')).toMatchObject({ outcome: 'limited' });
  });

  it.each([
    ['conch', [{ type: 3, name: 'question', value: 'Is the sky blue?' }]],
    ['caption', [{ type: 11, name: 'image', value: '700' }]],
    ['imagine', [{ type: 3, name: 'prompt', value: 'a frog' }]],
    [
      'edit',
      [
        { type: 11, name: 'image', value: '700' },
        { type: 3, name: 'prompt', value: 'a hat' },
      ],
    ],
  ])(
    'answers /%s privately with "That isn\'t set up yet." without a model provider',
    async (name, options) => {
      const image = {
        id: '700',
        filename: 'cat.png',
        content_type: 'image/png',
        size: 4,
        url: 'https://cdn.discordapp.com/cat.png',
      };
      const command = interaction(
        { user: { id: '200' } },
        { name, options, resolved: { attachments: { '700': image } } },
      );

      await handle(command, createUsage(sql, undefined));

      expect(callbacks()).toEqual([
        {
          type: InteractionResponseType.ChannelMessageWithSource,
          data: { content: "That isn't set up yet.", flags: MessageFlags.Ephemeral },
        },
      ]);
      expect(spans.map((span) => span.name)).toEqual([`interaction /${name}`]);
      expect(span(`interaction /${name}`)).toMatchObject({ outcome: 'not_set_up' });
    },
  );

  it('refuses an unknown Command privately', async () => {
    await handle(interaction({ user: { id: '200' } }, { name: 'gone' }));

    expect(callbacks()).toEqual([
      {
        type: InteractionResponseType.ChannelMessageWithSource,
        data: { content: 'Unknown command.', flags: MessageFlags.Ephemeral },
      },
    ]);
    expect(span('interaction /gone')).toMatchObject({ outcome: 'unknown' });
  });
});

describe('running Slash Commands', () => {
  it('logs a Command that crashes once', async () => {
    const crashing: SlashCommand = {
      ...conchCommand,
      async execute() {
        throw new Error('boom');
      },
    };

    await handle(conch({ guild_id: '300', member: { user: { id: '200' } } }), usage, {
      commands: [crashing],
    });

    expect(console.error).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        message: 'Command failed',
        command: '/conch',
        userId: '200',
        guildId: '300',
        error: expect.objectContaining({ message: 'boom' }),
        input: JSON.stringify([{ type: 3, name: 'question', value: 'Is the sky blue?' }]),
      }),
    );
    expect(callbacks()).toEqual([]);
    expect(span('/conch')).toEqual({ outcome: 'error', use: 'refunded' });
    expect(span('interaction /conch')).toMatchObject({ outcome: 'error' });
  });

  it('still replies, and logs it, when settling the Command’s Use fails', async () => {
    const failing: Usage = {
      hold: (kind) => ({
        ok: true,
        use: {
          kind,
          openai,
          settle: () => {
            throw new Error('SQLITE_FULL');
          },
        },
      }),
    };

    await handle(conch({ guild_id: '300', member: { user: { id: '200' } } }), failing);

    expect(callbacks()).toEqual([
      {
        type: InteractionResponseType.ChannelMessageWithSource,
        data: { content: 'Yes', allowed_mentions: NO_MENTIONS },
      },
    ]);
    expect(console.error).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        message: 'Settling a Use failed',
        command: '/conch',
        userId: '200',
        guildId: '300',
        error: expect.objectContaining({ message: 'SQLITE_FULL' }),
      }),
    );
    expect(span('/conch')).toEqual({ outcome: 'ok' });
    expect(span('interaction /conch')).toMatchObject({ outcome: 'ok' });
  });

  it('starts a deferred Command without waiting for Discord to accept "thinking"', async () => {
    let accept!: () => void;
    fetchMock.mockImplementation(async (url) => {
      if (!String(url).endsWith('/callback')) return Response.json({ id: 'original' });
      await new Promise<void>((resolve) => (accept = resolve));
      return new Response(null, { status: 204 });
    });

    const handled = handle(imagine('a frog'));
    await vi.waitFor(() => expect(openai.calls).toHaveLength(1));
    expect(edits()).toEqual([]);
    accept();
    await handled;

    expect(edits()).toEqual([
      {
        content: '> a frog',
        allowed_mentions: NO_MENTIONS,
        attachments: [{ id: 0, filename: 'image.png' }],
      },
    ]);
    expect(span('/imagine')).toEqual({ outcome: 'ok', use: 'counted' });
  });

  it('stops a deferred Command, without logging a crash, when Discord refuses "thinking"', async () => {
    fetchMock.mockImplementation(async () => new Response('Unknown interaction', { status: 404 }));
    const execute = vi.fn(
      (_data, { signal }: { signal: AbortSignal }) =>
        new Promise<never>((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason)),
        ),
    );
    const hanging: SlashCommand = { ...captionCommand, execute };

    await handle(interaction({ user: { id: '200' } }, { name: 'caption' }), usage, {
      commands: [hanging],
    });

    expect(execute).toHaveBeenCalledOnce();
    expect(edits()).toEqual([]);
    expect(console.error).not.toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Command failed' }),
    );
    expect(span('/caption')).toEqual({ outcome: 'error', use: 'refunded' });
    expect(span('interaction /caption')).toMatchObject({ outcome: 'error' });
  });

  it('stops a deferred Command, without logging a crash, when Discord can’t be reached', async () => {
    fetchMock.mockRejectedValue(new TypeError('Network connection lost'));
    const hanging: SlashCommand = {
      ...captionCommand,
      execute: (_data, { signal }: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason)),
        ),
    };

    await handle(interaction({ user: { id: '200' } }, { name: 'caption' }), usage, {
      commands: [hanging],
    });

    expect(console.error).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        message: 'Could not reach Discord with the interaction reply',
        error: expect.objectContaining({ message: 'Network connection lost' }),
      }),
    );
    expect(span('/caption')).toEqual({ outcome: 'error', use: 'refunded' });
    expect(span('interaction /caption')).toMatchObject({ outcome: 'error' });
  });

  const almostLateSlow = () => ({
    ...interaction({ user: { id: '200' } }, { name: 'slow' }),
    id: snowflake(Date.now() - 2_180),
  });

  it('upgrades a dynamically deferred Command past the pre-ack timeout once it acknowledges', async () => {
    const slow: SlashCommand = {
      definition: { name: 'slow', description: 'Slow.', type: ApplicationCommandType.ChatInput },
      async execute(_data, { signal, acknowledge }) {
        await acknowledge?.();
        await new Promise((resolve) => setTimeout(resolve, 150));
        signal.throwIfAborted();
        return { content: 'done' };
      },
    };

    await handle(almostLateSlow(), usage, { commands: [slow] });

    expect(callbacks()).toEqual([
      { type: InteractionResponseType.DeferredChannelMessageWithSource },
    ]);
    expect(edits()).toEqual([{ content: 'done', allowed_mentions: NO_MENTIONS }]);
    expect(span('interaction /slow')).toMatchObject({ deferred: true, outcome: 'ok' });
  });

  it('logs a dynamically deferred Command that crashes after the pre-ack window', async () => {
    const slowCrash: SlashCommand = {
      definition: { name: 'slow', description: 'Slow.', type: ApplicationCommandType.ChatInput },
      async execute(_data, { acknowledge }) {
        await acknowledge?.();
        await new Promise((resolve) => setTimeout(resolve, 150));
        throw new Error('boom after defer');
      },
    };

    await handle(almostLateSlow(), usage, { commands: [slowCrash] });

    expect(console.error).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        message: 'Command failed',
        command: '/slow',
        error: expect.objectContaining({ message: 'boom after defer' }),
      }),
    );
    expect(edits()).toEqual([]);
    expect(span('interaction /slow')).toMatchObject({ outcome: 'error' });
  });
});

describe('replying with files', () => {
  const image = new File(['png'], 'cat.png', { type: 'image/png' });

  async function expectImageUploadedThroughCallback(spanName: string) {
    const calls = callbackCalls();
    expect(calls).toHaveLength(1);
    const [[, init]] = calls as [[unknown, RequestInit]];
    const body = init.body as FormData;
    expect(body).toBeInstanceOf(FormData);
    expect(JSON.parse(body.get('payload_json') as string)).toEqual({
      type: InteractionResponseType.ChannelMessageWithSource,
      data: {
        content: 'here',
        allowed_mentions: NO_MENTIONS,
        attachments: [{ id: 0, filename: 'cat.png' }],
      },
    });
    const uploaded = body.get('files[0]') as File;
    expect(uploaded.name).toBe('cat.png');
    expect(await uploaded.text()).toBe('png');
    expect(new Headers(init.headers).has('Content-Type')).toBe(false);
    expect(span(spanName)).toMatchObject({ deferred: false, outcome: 'ok' });
  }

  it('uploads a Slash Command’s files through the callback, listed in its data, when it never deferred', async () => {
    const withImage: SlashCommand = {
      ...conchCommand,
      async execute() {
        return { content: 'here', files: [image] };
      },
    };

    await handle(conch({ user: { id: '200' } }), usage, { commands: [withImage] });

    await expectImageUploadedThroughCallback('interaction /conch');
  });

  it('uploads a Message Command’s files through the callback, listed in its data, when it never deferred', async () => {
    const withImage: MessageCommand = {
      ...mockCommand,
      execute: () => ({ content: 'here', files: [image] }),
    };

    await handle(
      interaction(
        { user: { id: '200' } },
        {
          type: 3,
          name: 'Mock',
          target_id: '800',
          resolved: { messages: { '800': { content: 'nice job' } } },
        },
      ),
      usage,
      { messageCommands: [withImage] },
    );

    await expectImageUploadedThroughCallback('interaction Mock');
  });
});

describe('encoding Discord payloads', () => {
  it('sends a text-only deferred edit as JSON', async () => {
    await handle(interaction({ user: { id: '200' } }, { name: 'caption' }));

    const init = editRequests()[0]![1]!;
    expect(new Headers(init.headers).get('Content-Type')).toBe('application/json');
    expect(init.body).not.toBeInstanceOf(FormData);
    expect(edits()).toEqual([
      {
        content: 'Upload a PNG, JPEG, WebP, or GIF image to caption.',
        allowed_mentions: NO_MENTIONS,
      },
    ]);
  });

  it('sends a deferred edit that carries a file as multipart', async () => {
    await handle(imagine('a frog'));

    expect(editRequests()[0]![1]!.body).toBeInstanceOf(FormData);
    expect(edits()).toEqual([
      {
        content: '> a frog',
        allowed_mentions: NO_MENTIONS,
        attachments: [{ id: 0, filename: 'image.png' }],
      },
    ]);
  });
});

describe('tracing', () => {
  it('spans the interaction and, inside it, the Command', async () => {
    await handle(conch({ guild_id: '300', member: { user: { id: '200' } } }));

    expect(spans).toEqual([
      {
        name: 'interaction /conch',
        attributes: {
          command: '/conch',
          interactionId: expect.any(String),
          guildId: '300',
          userId: '200',
          ageMs: expect.any(Number),
          deferred: false,
          outcome: 'ok',
        },
      },
      { name: '/conch', attributes: { outcome: 'ok', use: 'counted' } },
    ]);
  });

  it('skips, and warns about, an interaction that arrived too late to answer', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const late = { ...conch({ user: { id: '200' } }), id: snowflake(Date.now() - 3_500) };

    await handle(late);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(openai.calls).toEqual([]);
    expect(console.warn).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Interaction arrived too late to answer', userId: '200' }),
    );
    expect(spans).toEqual([
      expect.objectContaining({
        attributes: expect.objectContaining({ outcome: 'expired', ageMs: expect.any(Number) }),
      }),
    ]);
    expect(spans[0]!.attributes['ageMs']).toBeGreaterThanOrEqual(3_500);
  });
});

describe('skipping interactions without a user', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  it.each([
    ['a Slash Command', conch({ guild_id: '300' }), 'interaction /conch', '/conch'],
    [
      'an Autocomplete',
      autocomplete({ guild_id: '300' }, { name: 'radio' }),
      'autocomplete /radio',
      '/radio',
    ],
  ])(
    'skips, and warns about, %s with neither a member nor a user',
    async (_, command, spanName, name) => {
      await handle(command);

      expect(fetchMock).not.toHaveBeenCalled();
      expect(openai.calls).toEqual([]);
      expect(console.warn).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          message: 'Interaction arrived without a user',
          command: name,
          interactionId: expect.any(String),
          guildId: '300',
        }),
      );
      expect(spans.map((span) => span.name)).toEqual([spanName]);
      expect(span(spanName)).toEqual({ outcome: 'no_user' });
    },
  );
});

describe('Commands without a Kind', () => {
  it.each([
    ['/flip', { name: 'flip' }, /^🪙 \*\*(Heads|Tails)\*\*!$/],
    [
      'Mock',
      {
        type: 3,
        name: 'Mock',
        target_id: '800',
        resolved: { messages: { '800': { content: 'nice job' } } },
      },
      /^NiCe JoB$/,
    ],
  ])(
    'runs %s without holding a Use, even without a model provider',
    async (name, data, content) => {
      await handle(interaction({ user: { id: '200' } }, data), createUsage(sql, undefined));

      expect(callbacks()).toEqual([
        expect.objectContaining({
          data: expect.objectContaining({ content: expect.stringMatching(content) }),
        }),
      ]);
      expect(span(name)).toEqual({ outcome: 'ok' });
    },
  );
});

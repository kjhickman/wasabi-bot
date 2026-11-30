import { InteractionResponseType, MessageFlags, type APIInteraction } from 'discord-api-types/v10';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { caption as captionCommand } from '../src/commands/caption.ts';
import { reply } from '../src/commands/command.ts';
import { conch as conchCommand } from '../src/commands/conch.ts';
import type { CommandEnv } from '../src/env.ts';
import { handleInteraction } from '../src/gateway/interactions.ts';
import { createOpenAI, type OpenAIClient } from '../src/openai.ts';
import { takeUsage } from '../src/usage.ts';
import { snowflake } from './fixtures/builders.ts';
import { spans } from './fixtures/cloudflare-workers.ts';
import { sqlStorage } from './fixtures/sql.ts';

const env = {} as CommandEnv;
const fetchMock = vi.fn<typeof fetch>();
let sql: SqlStorage;
let openai: OpenAIClient | undefined;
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

function callbacks() {
  return fetchMock.mock.calls
    .filter(([url]) => String(url).endsWith('/callback'))
    .map(([, init]) => JSON.parse(init!.body as string));
}

function edits() {
  return fetchMock.mock.calls
    .filter(([url]) => String(url).endsWith('/messages/%40original'))
    .map(([, init]) => JSON.parse((init!.body as FormData).get('payload_json') as string));
}

function requests() {
  return sql.exec("SELECT user_id FROM usage WHERE kind = 'text'").toArray();
}

beforeEach(() => {
  sql = sqlStorage();
  spans.length = 0;
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url) =>
    String(url).endsWith('/v1/decisions')
      ? Response.json({ answers: [{ type: 'choice', choice: 'yes' }] })
      : new Response(null, { status: 204 }),
  );
  vi.stubGlobal('fetch', fetchMock);
  openai = createOpenAI({ OPENAI_API_KEY: 'test-key' });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('daily limits for slash commands', () => {
  it.each([
    ['in a server', { member: { user: { id: '200' } } }],
    ['in a DM', { user: { id: '200' } }],
  ])('counts a command that calls OpenAI %s', async (_, user) => {
    await handleInteraction(conch(user), env, sql, openai);

    expect(callbacks()).toEqual([
      { type: InteractionResponseType.ChannelMessageWithSource, data: { content: 'Yes' } },
    ]);
    expect(requests()).toEqual([{ user_id: '200' }]);
  });

  it('does not count a command that fails', async () => {
    const blank = interaction(
      { user: { id: '200' } },
      { name: 'conch', options: [{ type: 3, name: 'question', value: ' ' }] },
    );

    await handleInteraction(blank, env, sql, openai);

    expect(callbacks()[0].data.flags).toBe(MessageFlags.Ephemeral);
    expect(requests()).toEqual([]);
    expect(spans.map((span) => span.attributes['outcome'])).toEqual([
      'command_error',
      'command_error',
    ]);
  });

  it('logs and does not count a command that crashes', async () => {
    vi.spyOn(conchCommand, 'execute').mockRejectedValue(new Error('boom'));

    await handleInteraction(conch({ user: { id: '200' } }), env, sql, openai);

    expect(console.error).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Command failed',
        command: '/conch',
        userId: '200',
        error: expect.objectContaining({ message: 'boom' }),
        input: JSON.stringify([{ type: 3, name: 'question', value: 'Is the sky blue?' }]),
      }),
    );
    expect(requests()).toEqual([]);
    expect(spans.map((span) => span.attributes['outcome'])).toEqual(['error', 'error']);
  });

  it('edits a deferred command’s error into its reply without counting it', async () => {
    await handleInteraction(
      interaction({ user: { id: '200' } }, { name: 'caption' }),
      env,
      sql,
      openai,
    );

    expect(callbacks()).toEqual([
      { type: InteractionResponseType.DeferredChannelMessageWithSource },
    ]);
    expect(edits()).toEqual([
      { content: 'Upload a PNG, JPEG, WebP, or GIF image to caption.', attachments: [] },
    ]);
    expect(requests()).toEqual([]);
  });

  it('starts a deferred command without waiting for Discord to accept "thinking"', async () => {
    let accept!: () => void;
    fetchMock.mockImplementation(async (url) => {
      if (!String(url).endsWith('/callback')) return Response.json({ id: 'original' });
      await new Promise<void>((resolve) => (accept = resolve));
      return new Response(null, { status: 204 });
    });
    const execute = vi.spyOn(captionCommand, 'execute').mockResolvedValue(reply({ content: 'Ha' }));

    const handled = handleInteraction(
      interaction({ user: { id: '200' } }, { name: 'caption' }),
      env,
      sql,
      openai,
    );
    await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
    expect(edits()).toEqual([]);
    accept();
    await handled;

    expect(edits()).toEqual([{ content: 'Ha', attachments: [] }]);
    expect(requests()).toEqual([{ user_id: '200' }]);
  });

  it('stops a deferred command, without counting it, when Discord refuses "thinking"', async () => {
    fetchMock.mockImplementation(async () => new Response('Unknown interaction', { status: 404 }));
    const execute = vi
      .spyOn(captionCommand, 'execute')
      .mockImplementation(
        (_data, { signal }) =>
          new Promise((_resolve, reject) =>
            signal.addEventListener('abort', () => reject(signal.reason)),
          ),
      );

    await handleInteraction(
      interaction({ user: { id: '200' } }, { name: 'caption' }),
      env,
      sql,
      openai,
    );

    expect(execute).toHaveBeenCalledOnce();
    expect(edits()).toEqual([]);
    expect(requests()).toEqual([]);
    expect(spans[0]!.attributes['outcome']).toBe('error');
  });

  it('refuses privately over the limit without running the command', async () => {
    for (let i = 0; i < 100; i++) takeUsage(sql, 'text', '200');

    await handleInteraction(conch({ user: { id: '200' } }), env, sql, openai);

    expect(callbacks()).toEqual([
      {
        type: InteractionResponseType.ChannelMessageWithSource,
        data: {
          content: expect.stringMatching(/^You've used all 100 of your requests for today\./),
          flags: MessageFlags.Ephemeral,
        },
      },
    ]);
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('openai'))).toBe(false);
  });
});

describe('without an API key', () => {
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
  ])('answers /%s with "That isn\'t set up yet."', async (name, options) => {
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

    await handleInteraction(command, env, sql, undefined);

    const answers = [...callbacks().flatMap(({ data }) => data ?? []), ...edits()];
    expect(answers).toEqual([expect.objectContaining({ content: "That isn't set up yet." })]);
    expect(requests()).toEqual([]);
  });
});

describe('tracing', () => {
  it('spans the interaction and, inside it, the command and its model provider call', async () => {
    await handleInteraction(
      conch({ guild_id: '300', member: { user: { id: '200' } } }),
      env,
      sql,
      openai,
    );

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
      { name: '/conch', attributes: { outcome: 'ok' } },
      { name: 'openai.decision', attributes: { model: 'gpt-6-luna', status: 'completed' } },
    ]);
  });

  it('skips, and warns about, an interaction that arrived too late to answer', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const late = { ...conch({ user: { id: '200' } }), id: snowflake(Date.now() - 3_500) };

    await handleInteraction(late, env, sql, openai);

    expect(fetchMock).not.toHaveBeenCalled();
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

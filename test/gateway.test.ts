import { Log, LogLevel, Miniflare } from 'miniflare';
import { build } from 'vite-plus';
import { afterEach, assert, beforeAll, describe, expect, it, vi } from 'vite-plus/test';
import { commands, messageCommands } from '../src/commands/index.ts';
import { snowflakeTime } from '../src/discord.ts';
import type { Env } from '../src/env.ts';
import { snowflake } from './fixtures/builders.ts';

let gatewayCode: string;
let discordCode: string;
let runtime: Miniflare | undefined;

interface DiscordState {
  packets: {
    op: number;
    receivedAt: number;
    d: { presence?: { status: string }; session_id?: string; seq?: number };
  }[];
  urls: string[];
  callbacks: { type: number; data: { content: string } }[];
  replies: { content: string; message_reference: { message_id: string } }[];
  edits: { method: string; path: string; body: unknown; files: unknown[]; at: number }[];
  decisions: number;
  discoveries: number;
  connections: number;
  callbackTimes: number[];
  closeCodes: number[];
  commandSyncs: unknown[];
}

interface Status {
  started: boolean;
  connected: boolean;
  retryAt: string | null;
  error: string | null;
  lastEvent: string | null;
  commandsError: string | null;
  stopAt: string | null;
}

beforeAll(async () => {
  [gatewayCode, discordCode] = (await Promise.all(
    ['test/fixtures/gateway-worker.ts', 'test/fixtures/discord.ts'].map(async (file) => {
      const result = await build({
        configFile: false,
        envFile: false,
        logLevel: 'silent',
        ssr: { noExternal: true },
        build: {
          ssr: file,
          write: false,
          target: 'esnext',
          rolldownOptions: {
            external: ['cloudflare:workers', /^node:/],
            output: { codeSplitting: false },
          },
        },
      });
      assert('output' in result);
      const [chunk] = result.output;
      assert(chunk?.type === 'chunk');
      return chunk.code;
    }),
  )) as [string, string];
});

afterEach(async () => {
  await runtime?.dispose();
  runtime = undefined;
});

function createRuntime(mode: Env['GATEWAY_MODE'] = 'dev') {
  runtime = new Miniflare({
    log: new Log(LogLevel.NONE),
    telemetry: { enabled: false },
    workers: [
      {
        config: {
          name: 'bot',
          compatibilityDate: '2026-10-19',
          compatibilityFlags: ['nodejs_compat'],
          manifest: {
            mainModule: 'index.js',
            modules: { 'index.js': { type: 'esm', contents: gatewayCode } },
          },
          env: {
            DISCORD_GATEWAY: { type: 'durable-object', worker: 'bot', exportName: 'TestGateway' },
            GATEWAY_MODE: { type: 'json', value: mode },
            GATEWAY_CONTROL_TOKEN: { type: 'json', value: 'control-token' },
            DISCORD_BOT_TOKEN: { type: 'json', value: 'MTAw.bot-token' },
            OPENAI_API_KEY: { type: 'json', value: 'openai-token' },
          },
          exports: { TestGateway: { type: 'durable-object', storage: 'sqlite' } },
        },
        dev: { outboundService: { type: 'worker', worker: 'discord' } },
      },
      {
        config: {
          name: 'discord',
          compatibilityDate: '2026-10-19',
          manifest: {
            mainModule: 'index.js',
            modules: { 'index.js': { type: 'esm', contents: discordCode } },
          },
          env: {
            DISCORD: { type: 'durable-object', worker: 'discord', exportName: 'FakeDiscord' },
          },
          exports: { FakeDiscord: { type: 'durable-object', storage: 'sqlite' } },
        },
      },
    ],
  });
}

async function control(action: string) {
  return runtime!.dispatchFetch(`https://bot.test/gateway/${action}`, {
    method: action === 'status' ? 'GET' : 'POST',
    headers: { Authorization: 'Bearer control-token' },
  });
}

async function status(): Promise<Status> {
  return (await control('status')).json() as Promise<Status>;
}

async function fake(path: string, body?: unknown) {
  const discord = (await runtime!.getWorker('discord')) as unknown as { fetch: typeof fetch };
  return discord.fetch(
    `https://fake.test/${path}`,
    body === undefined
      ? undefined
      : {
          method: 'POST',
          body: JSON.stringify(body),
        },
  );
}

async function discordState(): Promise<DiscordState> {
  return (await fake('state')).json() as Promise<DiscordState>;
}

async function reconcile() {
  await (await runtime!.dispatchFetch('https://bot.test/_test/reconcile')).text();
}

async function connected() {
  try {
    await vi.waitFor(async () => expect((await status()).connected).toBe(true), { timeout: 8_000 });
  } catch (cause) {
    throw new Error(JSON.stringify({ status: await status(), discord: await discordState() }), {
      cause,
    });
  }
}

function conchInteraction(age = 0) {
  const id = snowflake(Date.now() - age);
  return {
    op: 0,
    t: 'INTERACTION_CREATE',
    s: 2,
    d: {
      type: 2,
      id,
      token: 'interaction-token',
      user: { id: '400' },
      data: {
        type: 1,
        name: 'conch',
        options: [{ type: 3, name: 'question', value: 'Is the sky blue?' }],
      },
    },
  };
}

function captionInteraction() {
  const id = snowflake();
  return {
    op: 0,
    t: 'INTERACTION_CREATE',
    s: 2,
    d: {
      type: 2,
      id,
      application_id: '900',
      token: 'interaction-token',
      user: { id: '400' },
      data: {
        type: 1,
        name: 'caption',
        options: [{ type: 11, name: 'image', value: '700' }],
        resolved: {
          attachments: {
            '700': {
              id: '700',
              filename: 'cat.png',
              content_type: 'image/png',
              size: 4,
              url: 'https://cdn.discordapp.com/ephemeral-attachments/1/700/cat.png',
            },
          },
        },
      },
    },
  };
}

function message(
  id: string,
  s: number,
  mentions = [{ id: '100', username: 'wasabibot' }],
  dm = false,
) {
  return {
    op: 0,
    t: 'MESSAGE_CREATE',
    s,
    d: {
      id,
      guild_id: dm ? undefined : '1',
      channel_id: '300',
      content: '<@100> hi',
      author: { id: '400', username: 'kyle' },
      mentions,
    },
  };
}

describe('Gateway in workerd', () => {
  it('keeps dev stopped by default, including after scheduled checks', async () => {
    createRuntime();
    await reconcile();

    expect(await status()).toMatchObject({ started: false, connected: false });
    expect((await discordState()).discoveries).toBe(0);
    expect(await (await runtime!.dispatchFetch('https://bot.test/_test/alarm')).json()).toBeNull();
  });

  it('starts dev without a duplicate connection when started again', async () => {
    createRuntime();
    expect((await control('start')).status).toBe(200);
    await connected();
    await (await control('start')).text();
    await reconcile();

    const state = await discordState();
    expect(state.packets.filter((packet) => packet.op === 2)).toHaveLength(1);
    expect(state.packets.find((packet) => packet.op === 2)!.d.presence!.status).toBe('online');
    expect(state.connections).toBe(1);
    expect((await status()).started).toBe(true);
    expect(JSON.stringify(await status())).not.toMatch(
      /bot-token|control-token|fake-session|openai-token/,
    );
  }, 15_000);

  it('syncs commands once and skips unchanged commands after later checks and restarts', async () => {
    createRuntime();
    await (await control('start')).text();
    await connected();
    await vi.waitFor(async () => expect((await discordState()).commandSyncs).toHaveLength(1));
    await reconcile();
    await (await runtime!.dispatchFetch('https://bot.test/_test/crash')).text();
    await reconcile();
    await connected();

    expect((await discordState()).commandSyncs).toEqual([
      [...commands, ...messageCommands].map((command) => command.definition),
    ]);
    expect((await status()).commandsError).toBeNull();
  }, 15_000);

  it('reports a rejected command sync and retries it on the next check', async () => {
    createRuntime();
    await fake('configure', { commandsStatus: 400 });
    await (await control('start')).text();
    await vi.waitFor(async () =>
      expect((await status()).commandsError).toBe(
        'Command sync failed: HTTP 400: Invalid Form Body',
      ),
    );

    await fake('configure', { commandsStatus: 200 });
    await reconcile();
    await vi.waitFor(async () => expect((await status()).commandsError).toBeNull());
    expect((await discordState()).commandSyncs).toHaveLength(2);
  });

  it('stops dev and does not let the scheduler or a restart re-enable it', async () => {
    createRuntime();
    await (await control('start')).text();
    await connected();
    await (await control('stop')).text();
    await (await runtime!.dispatchFetch('https://bot.test/_test/crash')).text();
    await reconcile();

    expect(await status()).toMatchObject({ started: false, connected: false });
    expect(await (await runtime!.dispatchFetch('https://bot.test/_test/alarm')).json()).toBeNull();
    await vi.waitFor(async () => expect((await discordState()).connections).toBe(0));
    expect((await discordState()).packets.filter((packet) => packet.op === 2)).toHaveLength(1);
  }, 15_000);

  it('stops staging once its time limit passes and keeps it stopped', async () => {
    createRuntime('staging');
    await (await control('start')).text();
    await connected();
    expect((await status()).stopAt).toEqual(expect.any(String));

    await vi.waitFor(
      async () => {
        await reconcile();
        expect(await status()).toMatchObject({ started: false, connected: false, stopAt: null });
      },
      { timeout: 8_000, interval: 500 },
    );
    await reconcile();

    expect((await status()).started).toBe(false);
    expect(await (await runtime!.dispatchFetch('https://bot.test/_test/alarm')).json()).toBeNull();
    await vi.waitFor(async () => expect((await discordState()).connections).toBe(0));
  }, 15_000);

  it('starts production automatically, but respects an explicit stop', async () => {
    createRuntime('prod');
    await reconcile();
    await connected();
    await (await control('stop')).text();
    await reconcile();

    expect((await status()).started).toBe(false);
    expect((await discordState()).discoveries).toBe(1);
  }, 15_000);

  it.each([true, false])(
    'fills in and saves the time limit of a stored lifecycle that predates it, started: %s',
    async (started) => {
      createRuntime('staging');
      await (
        await runtime!.dispatchFetch(
          `https://bot.test/_test/lifecycle-without-stop-at?started=${started}`,
        )
      ).text();
      await (await runtime!.dispatchFetch('https://bot.test/_test/crash')).text();

      const stored = await (
        await runtime!.dispatchFetch('https://bot.test/_test/stored-lifecycle')
      ).json();
      expect(stored).toMatchObject({ started, stopAt: started ? expect.any(Number) : null });
      expect(await status()).toMatchObject({
        started,
        stopAt: started ? expect.any(String) : null,
      });
    },
    15_000,
  );

  it('restores the resume URL, session and checkpointed sequence after a DO reset', async () => {
    createRuntime();
    await (await control('start')).text();
    await connected();
    await (
      await fake('emit', {
        op: 0,
        t: 'MESSAGE_CREATE',
        s: 5,
        d: { guild_id: '1', author: { bot: false }, mentions: [] },
      })
    ).text();
    await vi.waitFor(async () => expect((await status()).lastEvent).toBe('MESSAGE_CREATE'));
    await reconcile();
    await (await fake('emit', { op: 0, t: 'TYPING_START', s: 6, d: {} })).text();
    await vi.waitFor(async () => expect((await status()).lastEvent).toBe('TYPING_START'));
    await (await runtime!.dispatchFetch('https://bot.test/_test/crash')).text();
    await reconcile();
    await connected();

    const state = await discordState();
    expect(state.packets.filter((packet) => packet.op === 2)).toHaveLength(1);
    expect(state.packets.find((packet) => packet.op === 6)!.d).toMatchObject({
      session_id: 'fake-session-1',
      seq: 5,
    });
    expect(state.urls[1]).toContain('resume.discord.gg');
  }, 15_000);

  it('handles /conch directly and suppresses duplicate interaction side effects', async () => {
    createRuntime();
    await (await control('start')).text();
    await connected();
    const interaction = conchInteraction();
    await (await fake('emit', interaction)).text();
    await vi.waitFor(async () => expect((await discordState()).callbacks).toHaveLength(1));
    await (await fake('emit', { ...interaction, s: 3 })).text();
    await vi.waitFor(async () => expect((await status()).lastEvent).toBe('INTERACTION_CREATE'));
    await (await runtime!.dispatchFetch('https://bot.test/_test/crash')).text();
    await reconcile();
    await connected();
    await (await fake('emit', { ...interaction, s: 4 })).text();
    await vi.waitFor(async () => expect((await status()).lastEvent).toBe('INTERACTION_CREATE'));

    const state = await discordState();
    expect(state.decisions).toBe(1);
    expect(state.callbacks).toEqual([{ type: 4, data: { content: 'Yes' } }]);
  }, 15_000);

  it('answers the Mock message command', async () => {
    createRuntime();
    await (await control('start')).text();
    await connected();
    await (
      await fake('emit', {
        op: 0,
        t: 'INTERACTION_CREATE',
        s: 2,
        d: {
          type: 2,
          id: snowflake(),
          token: 'interaction-token',
          user: { id: '400' },
          data: {
            type: 3,
            name: 'Mock',
            target_id: '800',
            resolved: { messages: { '800': { content: 'nice job' } } },
          },
        },
      })
    ).text();
    await vi.waitFor(async () => expect((await discordState()).callbacks).toHaveLength(1));

    expect((await discordState()).callbacks).toEqual([
      { type: 4, data: { content: 'NiCe JoB', allowed_mentions: { parse: [] } } },
    ]);
  }, 15_000);

  it('defers /caption within the response window and edits in the image with a caption that takes longer', async () => {
    createRuntime();
    await (await fake('configure', { responseDelay: 3_500 })).text();
    await (await control('start')).text();
    await connected();
    const interaction = captionInteraction();
    const deadline = snowflakeTime(interaction.d.id) + 3_000;
    await (await fake('emit', interaction)).text();
    await vi.waitFor(async () => expect((await discordState()).edits).toHaveLength(1), {
      timeout: 8_000,
    });

    const state = await discordState();
    expect(state.callbacks).toEqual([{ type: 5 }]);
    expect(state.callbackTimes[0]).toBeLessThan(deadline);
    expect(state.edits).toEqual([
      {
        method: 'PATCH',
        path: '/api/v10/webhooks/900/interaction-token/messages/%40original',
        body: {
          content: 'Hey!',
          allowed_mentions: { parse: [] },
          attachments: [{ id: 0, filename: 'cat.png' }],
        },
        files: [
          { name: 'files[0]', filename: 'cat.png', type: 'image/png', bytes: [137, 80, 78, 71] },
        ],
        at: expect.any(Number),
      },
    ]);
    expect(state.edits[0]!.at).toBeGreaterThan(deadline);
  }, 15_000);

  it('replies once to each mention or DM and ignores other messages and replayed duplicates', async () => {
    createRuntime();
    await (await control('start')).text();
    await connected();
    await (await fake('emit', message('499', 2, []))).text();
    await (await fake('emit', message('500', 3))).text();
    await (await fake('emit', message('500', 4))).text();
    await (await fake('emit', message('501', 5))).text();
    await (await fake('emit', message('502', 6, [], true))).text();
    await vi.waitFor(async () => expect((await discordState()).replies).toHaveLength(3));

    const state = await discordState();
    expect(state.replies.map((reply) => reply.content)).toEqual(['Hey!', 'Hey!', 'Hey!']);
    expect(state.replies.map((reply) => reply.message_reference?.message_id).sort()).toEqual([
      '500',
      '501',
      undefined,
    ]);
  }, 15_000);

  it('pauses fatal intent failures instead of reconnecting on every cron tick', async () => {
    createRuntime();
    await (await control('start')).text();
    await connected();
    await (await fake('disconnect', { code: 4014 })).text();
    await vi.waitFor(async () => expect((await status()).error).toContain('4014'));
    await reconcile();
    await reconcile();

    expect((await status()).started).toBe(false);
    expect((await discordState()).discoveries).toBe(1);
  }, 15_000);

  it('does not identify when the session-start budget is exhausted', async () => {
    createRuntime();
    await (await fake('configure', { remaining: 0 })).text();
    await (await control('start')).text();
    await vi.waitFor(async () => expect((await status()).retryAt).not.toBeNull());
    await reconcile();

    expect((await discordState()).packets).toHaveLength(0);
    expect((await discordState()).discoveries).toBe(1);
    expect((await status()).error).toContain('allowance');
  });

  it('recovers an ordinary disconnect through the alarm without re-identifying', async () => {
    createRuntime();
    await (await control('start')).text();
    await connected();
    const armed = await (await runtime!.dispatchFetch('https://bot.test/_test/alarm')).json();
    await (await fake('disconnect', { code: 4000 })).text();
    await vi.waitFor(
      async () =>
        expect((await discordState()).packets.some((packet) => packet.op === 6)).toBe(true),
      { timeout: 8_000 },
    );
    await connected();

    expect((await discordState()).packets.filter((packet) => packet.op === 2)).toHaveLength(1);
    expect(await (await runtime!.dispatchFetch('https://bot.test/_test/alarm')).json()).not.toBe(
      armed,
    );
  }, 15_000);

  it('recovers through the watchdog when a closed socket never reports its close', async () => {
    createRuntime();
    await (await control('start')).text();
    await connected();
    await (await runtime!.dispatchFetch('https://bot.test/_test/zombie')).text();
    await reconcile();
    await vi.waitFor(
      async () =>
        expect((await discordState()).packets.some((packet) => packet.op === 6)).toBe(true),
      { timeout: 8_000 },
    );
    await connected();

    expect((await discordState()).packets.filter((packet) => packet.op === 2)).toHaveLength(1);
  }, 15_000);

  it('leaves a pending alarm in place when the scheduled check runs', async () => {
    createRuntime();
    await (await control('start')).text();
    await connected();
    const armed = await (await runtime!.dispatchFetch('https://bot.test/_test/alarm')).json();
    await reconcile();

    expect(await (await runtime!.dispatchFetch('https://bot.test/_test/alarm')).json()).toBe(armed);
  }, 15_000);

  it('re-arms the watchdog from a running alarm and keeps the connection', async () => {
    createRuntime();
    await (await control('start')).text();
    await connected();
    await (await runtime!.dispatchFetch('https://bot.test/_test/fire-alarm')).text();
    await vi.waitFor(async () =>
      expect(
        await (await runtime!.dispatchFetch('https://bot.test/_test/alarm')).json(),
      ).toBeGreaterThan(Date.now() + 20_000),
    );

    expect((await status()).connected).toBe(true);
    expect((await discordState()).connections).toBe(1);
  }, 15_000);

  it('re-arms the alarm when an alarm check fails, since Cloudflare retries it only six times', async () => {
    createRuntime();
    await (await control('start')).text();
    await connected();

    expect((await runtime!.dispatchFetch('https://bot.test/_test/fail-alarm')).status).toBe(204);
    expect(
      await (await runtime!.dispatchFetch('https://bot.test/_test/alarm')).json(),
    ).toBeGreaterThan(Date.now());
  }, 15_000);

  it('invalidates a non-resumable session and respects the persisted Identify cooldown', async () => {
    createRuntime();
    await (await control('start')).text();
    await connected();
    await (await fake('emit', { op: 9, d: false })).text();
    await vi.waitFor(
      async () =>
        expect((await discordState()).packets.filter((packet) => packet.op === 2)).toHaveLength(2),
      { timeout: 12_000 },
    );
    await connected();

    expect((await discordState()).packets.some((packet) => packet.op === 6)).toBe(false);
  }, 15_000);

  it('falls back to a fresh session when the resume endpoint stays broken, even across a DO reset', async () => {
    createRuntime('prod');
    await reconcile();
    await connected();
    await (await fake('configure', { resumeStatus: 503 })).text();
    await (await fake('emit', { op: 7 })).text();
    await vi.waitFor(
      async () => {
        const resumes = (await discordState()).urls.filter(
          (url) => new URL(url).hostname === 'resume.discord.gg',
        );
        expect(resumes).toHaveLength(1);
        expect((await status()).retryAt).not.toBeNull();
      },
      { timeout: 8_000 },
    );
    await (await runtime!.dispatchFetch('https://bot.test/_test/crash')).text();
    await reconcile();
    await vi.waitFor(
      async () => {
        expect((await discordState()).packets.filter((packet) => packet.op === 2)).toHaveLength(2);
      },
      { timeout: 20_000 },
    );
    await connected();

    const state = await discordState();
    expect(state.urls.filter((url) => new URL(url).hostname === 'resume.discord.gg')).toHaveLength(
      3,
    );
    expect(new URL(state.urls.at(-1)!).hostname).toBe('gateway.discord.gg');
    expect((await status()).error).toBeNull();
  }, 30_000);

  it('stops an in-flight handshake without letting it reconnect later', async () => {
    createRuntime();
    await (await fake('configure', { holdReady: true })).text();
    await (await control('start')).text();
    await vi.waitFor(async () =>
      expect((await discordState()).packets.some((packet) => packet.op === 2)).toBe(true),
    );
    await (await control('stop')).text();
    await (await fake('configure', { holdReady: false })).text();
    await reconcile();

    await vi.waitFor(async () => expect((await discordState()).connections).toBe(0));
    expect(await status()).toMatchObject({ started: false, connected: false });
    expect((await discordState()).discoveries).toBe(1);
  });

  it('resumes the session without a backoff when Discord requests a reconnect', async () => {
    createRuntime();
    await (await control('start')).text();
    await connected();
    const armed = await (await runtime!.dispatchFetch('https://bot.test/_test/alarm')).json();
    await (await fake('emit', { op: 7 })).text();
    await vi.waitFor(async () => expect((await status()).lastEvent).toBe('RESUMED'), {
      timeout: 8_000,
    });

    const state = await discordState();
    expect(state.packets.filter((packet) => packet.op === 2)).toHaveLength(1);
    expect(state.packets.find((packet) => packet.op === 6)!.d).toMatchObject({
      session_id: 'fake-session-1',
    });
    expect(state.closeCodes).toContain(3000);
    expect(state.closeCodes).not.toContain(1000);
    expect(await (await runtime!.dispatchFetch('https://bot.test/_test/alarm')).json()).toBe(armed);
  }, 15_000);

  it('starts the Identify cooldown at transmission, even after a slow handshake', async () => {
    createRuntime();
    await (await fake('configure', { openDelay: 1_100 })).text();
    await (await control('start')).text();
    await connected();
    await (await fake('configure', { openDelay: 0 })).text();
    await (await fake('disconnect', { code: 4007 })).text();
    await vi.waitFor(
      async () =>
        expect((await discordState()).packets.filter((packet) => packet.op === 2)).toHaveLength(2),
      { timeout: 12_000 },
    );

    const identifies = (await discordState()).packets.filter((packet) => packet.op === 2);
    expect(identifies[1]!.receivedAt - identifies[0]!.receivedAt).toBeGreaterThanOrEqual(800);
  }, 25_000);

  it('shortens generation for delayed interactions to leave time for the direct callback', async () => {
    createRuntime();
    await (await fake('configure', { decisionDelay: 2_000 })).text();
    await (await control('start')).text();
    await connected();
    const interaction = conchInteraction(1_000);
    const deadline = snowflakeTime(interaction.d.id) + 3_000;
    await (await fake('emit', interaction)).text();
    await vi.waitFor(async () => expect((await discordState()).callbacks).toHaveLength(1), {
      timeout: 4_000,
    });

    const state = await discordState();
    expect(state.decisions).toBe(1);
    expect(state.callbackTimes[0]).toBeLessThan(deadline);
    expect(state.callbacks[0]!.data.content).toBe("The conch couldn't answer. Try again.");
    expect(state.callbacks[0]!.type).toBe(4);
  }, 10_000);

  it('ignores the result of Gateway discovery after that generation is stopped', async () => {
    createRuntime();
    await (await fake('configure', { holdDiscovery: true, discoveryStatus: 401 })).text();
    await (await control('start')).text();
    await vi.waitFor(async () => expect((await discordState()).discoveries).toBe(1));
    await (await control('stop')).text();
    await (await fake('release', {})).text();
    await reconcile();

    expect(await status()).toMatchObject({ started: false, connected: false, error: null });
    expect((await discordState()).connections).toBe(0);
  });
});

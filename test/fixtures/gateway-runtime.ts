import { Log, LogLevel, Miniflare } from 'miniflare';
import { builtinModules } from 'node:module';
import { build, esmExternalRequirePlugin } from 'vite-plus';
import { assert, expect, vi } from 'vite-plus/test';
import type { Env } from '../../src/env.ts';
import type { ResponseInputItem } from '../../src/openai.ts';

let gatewayCode: string;
let discordCode: string;
export let runtime: Miniflare | undefined;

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
  commandSyncs: unknown[];
  historyReads: number;
  responseInputs: ResponseInputItem[][];
}

interface Status {
  started: boolean;
  connected: boolean;
  error: string | null;
  lastEvent: string | null;
  commandsError: string | null;
}

export async function buildWorkers() {
  [gatewayCode, discordCode] = (await Promise.all(
    ['test/fixtures/gateway-worker.ts', 'test/fixtures/discord.ts'].map(async (file) => {
      const result = await build({
        configFile: false,
        envFile: false,
        logLevel: 'silent',
        ssr: { noExternal: true },
        plugins: [esmExternalRequirePlugin({ external: [...builtinModules] })],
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
}

export async function disposeRuntime() {
  await runtime?.dispose();
  runtime = undefined;
}

export function createRuntime(
  mode: Env['GATEWAY_MODE'] = 'dev',
  vars: Record<string, string> = {},
) {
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
            RADIO: { type: 'durable-object', worker: 'bot', exportName: 'FakeRadio' },
            GATEWAY_MODE: { type: 'json', value: mode },
            GATEWAY_CONTROL_TOKEN: { type: 'json', value: 'control-token' },
            DISCORD_BOT_TOKEN: { type: 'json', value: 'MTAw.bot-token' },
            OPENAI_API_KEY: { type: 'json', value: 'openai-token' },
            ...Object.fromEntries(
              Object.entries(vars).map(([name, value]) => [name, { type: 'json', value }]),
            ),
          },
          exports: {
            TestGateway: { type: 'durable-object', storage: 'sqlite' },
            FakeRadio: { type: 'durable-object', storage: 'sqlite' },
          },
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

export async function control(action: string) {
  return runtime!.dispatchFetch(`https://bot.test/gateway/${action}`, {
    method: action === 'status' ? 'GET' : 'POST',
    headers: { Authorization: 'Bearer control-token' },
  });
}

export async function status(): Promise<Status> {
  return (await control('status')).json() as Promise<Status>;
}

export async function fake(path: string, body?: unknown) {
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

export async function discordState(): Promise<DiscordState> {
  return (await fake('state')).json() as Promise<DiscordState>;
}

export async function reconcile() {
  await (await runtime!.dispatchFetch('https://bot.test/_test/reconcile')).text();
}

export async function connected() {
  try {
    await vi.waitFor(async () => expect((await status()).connected).toBe(true), { timeout: 8_000 });
  } catch (cause) {
    throw new Error(JSON.stringify({ status: await status(), discord: await discordState() }), {
      cause,
    });
  }
}

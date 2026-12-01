import { afterEach, beforeAll, describe, expect, it, vi } from 'vite-plus/test';
import { commands, messageCommands } from '../src/commands/index.ts';
import {
  buildWorkers,
  connected,
  control,
  createRuntime,
  discordState,
  disposeRuntime,
  fake,
  reconcile,
  runtime,
  status,
} from './fixtures/gateway-runtime.ts';

beforeAll(buildWorkers);
afterEach(disposeRuntime);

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

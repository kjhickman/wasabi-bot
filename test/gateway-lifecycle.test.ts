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

  it('leaves the shared commands alone when it answers in only one channel', async () => {
    createRuntime('dev', { ONLY_CHANNEL_ID: '42' });
    await (await control('start')).text();
    await connected();
    await reconcile();

    expect((await discordState()).commandSyncs).toEqual([]);
    expect((await status()).commandsError).toBeNull();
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
});

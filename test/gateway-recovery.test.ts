import { afterEach, beforeAll, describe, expect, it, vi } from 'vite-plus/test';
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
});

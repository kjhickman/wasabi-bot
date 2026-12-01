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
});

import type { APIUser } from 'discord-api-types/v10';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { Env } from '../src/env.ts';
import { createLifecycle } from '../src/gateway/lifecycle.ts';
import { durableStorage } from './fixtures/storage.ts';
import { FakeSocket } from './fixtures/websocket.ts';

const NOW = Date.UTC(2026, 11, 1, 12);
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const BOT = { id: '100', username: 'wasabibot', global_name: null } as APIUser;

const discord = {
  identifiedAt: [] as number[],
  liveSessions: new Set<string>(),
  holdReady: false,
  helloDelay: 0,
  resumeBroken: false,
};

class DiscordSocket extends FakeSocket {
  private sessionId: string | undefined;

  constructor(url: string) {
    super(url);
    if (new URL(url).hostname === 'resume.discord.gg' && discord.resumeBroken) {
      queueMicrotask(() => this.closeFromServer(1006));
      return;
    }
    const hello = () => this.receive({ op: 10, d: { heartbeat_interval: 45_000 } });
    if (discord.helloDelay) setTimeout(hello, discord.helloDelay);
    else queueMicrotask(hello);
  }

  override send(data: string) {
    super.send(data);
    const packet = JSON.parse(data);
    queueMicrotask(() => this.answer(packet));
  }

  override close(code: number) {
    super.close(code);
    if (code === 1000 && this.sessionId) discord.liveSessions.delete(this.sessionId);
  }

  private answer(packet: { op: number; d: { session_id: string; seq: number } }) {
    if (this.readyState !== FakeSocket.OPEN) return;
    if (packet.op === 1) this.receive({ op: 11 });
    if (packet.op === 2) {
      discord.identifiedAt.push(Date.now());
      if (discord.holdReady) return;
      this.sessionId = `fake-session-${discord.identifiedAt.length}`;
      discord.liveSessions.add(this.sessionId);
      this.receive({
        op: 0,
        t: 'READY',
        s: 1,
        d: {
          session_id: this.sessionId,
          resume_gateway_url: 'wss://resume.discord.gg',
          user: BOT,
        },
      });
    }
    if (packet.op === 6) {
      this.sessionId = packet.d.session_id;
      if (discord.liveSessions.has(this.sessionId)) {
        this.receive({ op: 0, t: 'RESUMED', s: packet.d.seq + 1, d: {} });
      } else {
        this.receive({ op: 9, d: false });
      }
    }
  }
}

const fetchMock = vi.fn<typeof fetch>();
let discovery: () => Response | Promise<Response>;

function discoveryAnswer({ shards = 1, remaining = 1000 } = {}) {
  return Response.json({
    url: 'wss://gateway.discord.gg',
    shards,
    session_start_limit: { total: 1000, remaining, reset_after: 10 * MINUTE, max_concurrency: 1 },
  });
}

function discoveries() {
  return fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/gateway/bot')).length;
}

function sockets() {
  return FakeSocket.opened;
}

function packets(op: number) {
  return sockets().flatMap((socket) => socket.sent.filter((packet) => packet.op === op));
}

function hosts() {
  return sockets().map((socket) => new URL(socket.url).hostname);
}

type Gateway = ReturnType<typeof gateway>;

function gateway({
  mode = 'dev' as Env['GATEWAY_MODE'],
  storage = durableStorage(),
  env = {} as Partial<Env>,
} = {}) {
  const pending: Promise<unknown>[] = [];
  const received = vi.fn();
  const lifecycle = createLifecycle({
    storage,
    env: {
      GATEWAY_MODE: mode,
      DISCORD_BOT_TOKEN: 'bot-token',
      GATEWAY_CONTROL_TOKEN: 'control-token',
      ...env,
    },
    waitUntil: (promise) => pending.push(promise),
    received,
    dropped: () => undefined,
  });

  async function settle() {
    for (let round = 0; round < 10; round++) {
      await vi.advanceTimersByTimeAsync(0);
      while (pending.length) await pending.shift();
    }
  }

  async function passTime(ms: number) {
    const until = Date.now() + ms;
    await settle();
    for (;;) {
      const alarm = await storage.getAlarm();
      if (alarm === null || alarm > until) break;
      await vi.advanceTimersByTimeAsync(Math.max(0, alarm - Date.now()));
      await storage.deleteAlarm();
      await lifecycle.tick();
      await settle();
    }
    await vi.advanceTimersByTimeAsync(until - Date.now());
    await settle();
  }

  async function reset() {
    vi.clearAllTimers();
    for (const socket of sockets()) socket.dieSilently();
    return gateway({ mode, storage, env });
  }

  return { lifecycle, storage, received, settle, passTime, reset };
}

async function connectedGateway(options?: Parameters<typeof gateway>[0]) {
  const started = gateway(options);
  await started.lifecycle.start();
  await started.settle();
  expect(started.lifecycle.status().connected).toBe(true);
  return started;
}

function waitFor(g: Gateway) {
  const { retryAt } = g.lifecycle.status();
  return retryAt === null ? null : Date.parse(retryAt) - Date.now();
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.stubGlobal('WebSocket', DiscordSocket);
  vi.stubGlobal('fetch', fetchMock);
  FakeSocket.opened = [];
  Object.assign(discord, {
    identifiedAt: [],
    liveSessions: new Set(),
    holdReady: false,
    helloDelay: 0,
    resumeBroken: false,
  });
  discovery = () => discoveryAnswer();
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => discovery());
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Gateway Lifecycle', () => {
  describe('starting and stopping', () => {
    it('keeps Dev Stopped by default through scheduled checks', async () => {
      const { lifecycle, storage, passTime } = gateway();

      await lifecycle.tick();
      await passTime(15 * MINUTE);
      await lifecycle.tick();

      expect(lifecycle.status()).toMatchObject({ started: false, connected: false });
      expect(discoveries()).toBe(0);
      expect(await storage.getAlarm()).toBeNull();
    });

    it('starts Prod without an operator', async () => {
      const { lifecycle, settle } = gateway({ mode: 'prod' });

      await lifecycle.tick();
      await settle();

      expect(lifecycle.status()).toMatchObject({ started: true, connected: true });
    });

    it('connects on start, and a second start leaves the Connection alone', async () => {
      const { lifecycle, settle } = await connectedGateway();

      await lifecycle.start();
      await lifecycle.tick();
      await settle();

      expect(sockets()).toHaveLength(1);
      expect(packets(2)).toEqual([
        {
          op: 2,
          d: expect.objectContaining({ presence: expect.objectContaining({ status: 'online' }) }),
        },
      ]);
      expect(lifecycle.status()).toMatchObject({ started: true, connected: true, error: null });
      expect(JSON.stringify(lifecycle.status())).not.toMatch(/bot-token|control-token|session/);
    });

    it('arms the watchdog while Started and deletes the alarm on stop', async () => {
      const { lifecycle, storage } = await connectedGateway();
      expect(await storage.getAlarm()).toBe(NOW + 30 * SECOND);

      await lifecycle.stop();

      expect(await storage.getAlarm()).toBeNull();
    });

    it('holds a stop through scheduled checks and a reset', async () => {
      const first = await connectedGateway();

      await first.lifecycle.stop();
      await first.lifecycle.tick();
      const second = await first.reset();
      await second.lifecycle.tick();
      await second.passTime(10 * MINUTE);

      expect(second.lifecycle.status()).toMatchObject({ started: false, connected: false });
      expect(sockets()[0]!.closedWith).toBe(1000);
      expect(sockets()).toHaveLength(1);
      expect(discoveries()).toBe(1);
    });

    it('stops Staging two hours after a start and keeps it Stopped', async () => {
      const { lifecycle, storage, passTime } = await connectedGateway({ mode: 'staging' });
      expect(lifecycle.status().stopAt).toBe(new Date(NOW + 2 * 60 * MINUTE).toISOString());

      await passTime(2 * 60 * MINUTE - SECOND);
      expect(lifecycle.status().started).toBe(true);
      await passTime(30 * SECOND);
      await lifecycle.tick();

      expect(lifecycle.status()).toMatchObject({ started: false, connected: false, stopAt: null });
      expect(await storage.getAlarm()).toBeNull();
      expect(sockets()).toHaveLength(1);
    });

    it.each(['DISCORD_BOT_TOKEN', 'GATEWAY_CONTROL_TOKEN'])(
      'stops itself and names the settings when %s is missing',
      async (missing) => {
        const { lifecycle, storage } = gateway({ env: { [missing]: undefined } });

        await lifecycle.start();

        expect(lifecycle.status()).toMatchObject({
          started: false,
          error: 'Set DISCORD_BOT_TOKEN and GATEWAY_CONTROL_TOKEN before starting the Gateway.',
        });
        expect(discoveries()).toBe(0);
        expect(await storage.getAlarm()).toBeNull();
      },
    );

    it('stops itself when Discord recommends more than one shard', async () => {
      discovery = () => discoveryAnswer({ shards: 2 });
      const { lifecycle, settle, passTime } = gateway();

      await lifecycle.start();
      await settle();
      await passTime(10 * MINUTE);

      expect(lifecycle.status()).toMatchObject({
        started: false,
        error: 'Discord recommends multiple shards; this deployment supports one shard.',
      });
      expect(sockets()).toHaveLength(0);
    });

    it('stops itself on a fatal close and does not reconnect', async () => {
      const { lifecycle, passTime } = await connectedGateway();

      sockets()[0]!.closeFromServer(4014);
      await passTime(10 * MINUTE);

      expect(lifecycle.status()).toMatchObject({ started: false, connected: false });
      expect(lifecycle.status().error).toContain('4014');
      expect(discoveries()).toBe(1);
      expect(sockets()).toHaveLength(1);
    });

    it('lets a stop during the handshake win', async () => {
      discord.holdReady = true;
      const { lifecycle, settle, passTime } = gateway();
      await lifecycle.start();
      await settle();
      expect(packets(2)).toHaveLength(1);

      await lifecycle.stop();
      await passTime(10 * MINUTE);

      expect(lifecycle.status()).toMatchObject({ started: false, connected: false });
      expect(sockets()).toHaveLength(1);
      expect(sockets()[0]!.closedWith).toBe(1000);
      expect(discoveries()).toBe(1);
    });

    it('ignores a discovery answer that arrives after a stop', async () => {
      let answer!: (response: Response) => void;
      discovery = () => new Promise((resolve) => (answer = resolve));
      const { lifecycle, settle } = gateway();
      await lifecycle.start();
      await vi.advanceTimersByTimeAsync(0);

      await lifecycle.stop();
      answer(new Response('Rejected', { status: 401 }));
      await settle();
      await lifecycle.tick();

      expect(lifecycle.status()).toMatchObject({ started: false, connected: false, error: null });
      expect(sockets()).toHaveLength(0);
    });
  });

  describe('waiting before a retry', () => {
    it('doubles the wait with each failure and stops growing at five minutes', async () => {
      discovery = () => new Response('Unavailable', { status: 503 });
      const g = gateway();
      await g.lifecycle.start();
      await g.settle();

      const waits: number[] = [];
      for (let failure = 0; failure < 10; failure++) {
        const wait = waitFor(g)!;
        waits.push(wait / SECOND);
        await g.passTime(wait);
      }

      expect(waits).toEqual([2, 4, 8, 16, 32, 64, 128, 256, 300, 300]);
      expect(discoveries()).toBe(11);
    });

    it.each([
      { header: 'no Retry-After', retryAfter: null, seconds: 60 },
      { header: 'a shorter Retry-After', retryAfter: '5', seconds: 60 },
      { header: 'a longer Retry-After', retryAfter: '120', seconds: 120 },
    ])(
      'waits $seconds seconds after a rate-limited discovery with $header',
      async ({ retryAfter, seconds }) => {
        const headers: Record<string, string> = retryAfter ? { 'Retry-After': retryAfter } : {};
        discovery = () => new Response('Too many', { status: 429, headers });
        const g = gateway();
        await g.lifecycle.start();
        await g.settle();
        expect(waitFor(g)).toBe(seconds * SECOND);
        discovery = () => discoveryAnswer();

        await g.passTime(seconds * SECOND - 1);
        expect(discoveries()).toBe(1);
        await g.passTime(1);

        expect(discoveries()).toBe(2);
        expect(g.lifecycle.status().connected).toBe(true);
      },
    );

    it('keeps a backoff that is longer than a rate limit', async () => {
      discovery = () => new Response('Unavailable', { status: 503 });
      const g = gateway();
      await g.lifecycle.start();
      await g.settle();
      for (let failure = 1; failure < 7; failure++) await g.passTime(waitFor(g)!);
      expect(waitFor(g)).toBe(128 * SECOND);

      discovery = () => new Response('Too many', { status: 429, headers: { 'Retry-After': '1' } });
      await g.passTime(waitFor(g)!);

      expect(waitFor(g)).toBe(256 * SECOND);
    });

    it('does not Identify while the session-start allowance is nearly spent', async () => {
      discovery = () => discoveryAnswer({ remaining: 5 });
      const { lifecycle, settle, passTime } = gateway();

      await lifecycle.start();
      await settle();
      await passTime(5 * MINUTE);

      expect(sockets()).toHaveLength(0);
      expect(discoveries()).toBe(1);
      expect(lifecycle.status()).toMatchObject({
        started: true,
        retryAt: new Date(NOW + 10 * MINUTE).toISOString(),
        error: 'Waiting for the Discord session-start allowance to reset.',
      });
    });
  });

  describe('recovering a Connection', () => {
    it('resumes after an ordinary disconnect, through the alarm', async () => {
      const g = await connectedGateway();

      sockets()[0]!.closeFromServer(4000);
      expect(waitFor(g)).toBe(2 * SECOND);
      await g.passTime(2 * SECOND);

      expect(hosts()).toEqual(['gateway.discord.gg', 'resume.discord.gg']);
      expect(packets(2)).toHaveLength(1);
      expect(packets(6)).toEqual([
        { op: 6, d: { token: 'bot-token', session_id: 'fake-session-1', seq: 1 } },
      ]);
      expect(g.lifecycle.status()).toMatchObject({ connected: true, lastEvent: 'RESUMED' });
    });

    it('replaces a Connection that died without closing, through the watchdog', async () => {
      const g = await connectedGateway();

      sockets()[0]!.dieSilently();
      await g.passTime(30 * SECOND);
      expect(g.lifecycle.status().connected).toBe(false);
      await g.passTime(2 * SECOND);

      expect(hosts()).toEqual(['gateway.discord.gg', 'resume.discord.gg']);
      expect(packets(2)).toHaveLength(1);
      expect(g.lifecycle.status().connected).toBe(true);
    });

    it('still arms an alarm when a tick fails', async () => {
      const { lifecycle, storage } = await connectedGateway();
      await vi.advanceTimersByTimeAsync(30 * SECOND);
      await storage.deleteAlarm();
      vi.spyOn(storage.kv, 'put').mockImplementation(() => {
        throw new Error('storage unavailable');
      });

      await expect(lifecycle.tick()).rejects.toThrow('storage unavailable');

      expect(await storage.getAlarm()).toBe(NOW + 60 * SECOND);
    });

    it('leaves a pending alarm in place on a scheduled check', async () => {
      const { lifecycle, storage } = await connectedGateway();
      await vi.advanceTimersByTimeAsync(10 * SECOND);

      await lifecycle.tick();

      expect(await storage.getAlarm()).toBe(NOW + 30 * SECOND);
    });

    it('resumes at once, keeping the Session, when Discord asks for a reconnect', async () => {
      const g = await connectedGateway();

      sockets()[0]!.receive({ op: 7 });
      await g.settle();

      expect(sockets()[0]!.closedWith).toBe(3000);
      expect(hosts()).toEqual(['gateway.discord.gg', 'resume.discord.gg']);
      expect(packets(2)).toHaveLength(1);
      expect(g.lifecycle.status()).toMatchObject({
        connected: true,
        retryAt: null,
        lastEvent: 'RESUMED',
      });
      expect(await g.storage.getAlarm()).toBe(NOW + 30 * SECOND);
    });

    it('replaces an invalidated Session once the Identify cooldown has passed', async () => {
      const g = await connectedGateway();

      sockets()[0]!.receive({ op: 9, d: false });
      await g.passTime(5 * SECOND);
      expect(packets(2)).toHaveLength(1);
      await g.passTime(SECOND);

      expect(packets(6)).toHaveLength(0);
      expect(discord.identifiedAt).toEqual([NOW, NOW + 6 * SECOND]);
      expect(g.lifecycle.status().connected).toBe(true);
    });

    it('counts the Identify cooldown from when Identify was sent, after a slow handshake', async () => {
      discord.helloDelay = 5 * SECOND;
      const g = gateway();
      await g.lifecycle.start();
      await g.passTime(5 * SECOND);
      expect(g.lifecycle.status().connected).toBe(true);
      discord.helloDelay = 0;

      sockets()[0]!.closeFromServer(4007);
      await g.passTime(MINUTE);

      expect(discord.identifiedAt).toEqual([NOW + 5 * SECOND, NOW + 11 * SECOND]);
    });

    it('gives up on a resume that keeps failing and starts a fresh Session, across a reset', async () => {
      const first = await connectedGateway({ mode: 'prod' });
      discord.resumeBroken = true;

      sockets()[0]!.receive({ op: 7 });
      await first.settle();
      expect(waitFor(first)).toBe(2 * SECOND);
      const second = await first.reset();
      await second.lifecycle.tick();
      await second.passTime(MINUTE);

      expect(hosts()).toEqual([
        'gateway.discord.gg',
        'resume.discord.gg',
        'resume.discord.gg',
        'resume.discord.gg',
        'gateway.discord.gg',
      ]);
      expect(packets(2)).toHaveLength(2);
      expect(second.lifecycle.status()).toMatchObject({ connected: true, error: null });
    });
  });

  describe('the Session', () => {
    it('saves the Session sequence on a tick, not with each event', async () => {
      const first = await connectedGateway();
      sockets()[0]!.receive({ op: 0, t: 'MESSAGE_CREATE', s: 5, d: {} });
      await first.lifecycle.tick();
      sockets()[0]!.receive({ op: 0, t: 'TYPING_START', s: 6, d: {} });
      expect(first.lifecycle.status().lastEvent).toBe('TYPING_START');

      const second = await first.reset();
      await second.lifecycle.tick();
      await second.settle();

      expect(hosts()).toEqual(['gateway.discord.gg', 'resume.discord.gg']);
      expect(packets(6)).toEqual([
        { op: 6, d: { token: 'bot-token', session_id: 'fake-session-1', seq: 5 } },
      ]);
    });

    it("passes each event on with the Session's bot user and knows the bot's id", async () => {
      const g = gateway();
      expect(g.lifecycle.botId()).toBeUndefined();
      await g.lifecycle.start();
      await g.settle();

      sockets()[0]!.receive({ op: 0, t: 'MESSAGE_CREATE', s: 2, d: {} });

      expect(g.received).toHaveBeenLastCalledWith(
        expect.objectContaining({ t: 'MESSAGE_CREATE' }),
        BOT,
      );
      expect(g.lifecycle.botId()).toBe('100');
    });

    it('sends voice state updates only while Connected', async () => {
      const data = { guild_id: '300', channel_id: '400', self_mute: false, self_deaf: true };
      const g = gateway();
      expect(g.lifecycle.updateVoiceState(data)).toBe(false);
      await g.lifecycle.start();
      await g.settle();

      expect(g.lifecycle.updateVoiceState(data)).toBe(true);
      expect(packets(4)).toEqual([{ op: 4, d: data }]);
    });
  });
});

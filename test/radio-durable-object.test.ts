import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { Env } from '../src/env.ts';
import { Radio, RadioCallback } from '../src/radio/durable-object.ts';
import { spans } from './fixtures/cloudflare-workers.ts';

vi.mock('cloudflare:workers', async (importOriginal) => {
  class Base {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  }
  return { ...(await importOriginal<object>()), DurableObject: Base, WorkerEntrypoint: Base };
});

const STATION = { name: '101 SMOOTH JAZZ', url: 'http://jking.cdnstream1.com/b22139_128mp3' };
const RADIO_IMAGE = 'registry.cloudflare.com/account/radio-player@sha256:abc123';
const LEAVE = { guild_id: '300', channel_id: null, self_mute: false, self_deaf: false };
const KILLED = new Error('Container exited with unexpected exit code: 137');

class FakeContainer {
  running = false;
  images: Record<string, string> = { radio: RADIO_IMAGE };
  requests: { path: string; body: unknown }[] = [];
  replies: Record<string, () => Response> = {
    '/status': () => Response.json({ active: true }),
  };
  private exit = Promise.withResolvers<void>();
  start = vi.fn(() => {
    if (this.running) throw new Error('The container is already running.');
    this.running = true;
    this.exit = Promise.withResolvers<void>();
  });
  destroy = vi.fn(async () => this.crash(KILLED));
  monitor = vi.fn(() => this.exit.promise);
  setInactivityTimeout = vi.fn(async () => {});
  interceptOutboundHttp = vi.fn(async () => {});

  getTcpPort() {
    return {
      fetch: async (url: string, init: RequestInit) => {
        const { pathname } = new URL(url);
        this.requests.push({ path: pathname, body: init.body && JSON.parse(init.body as string) });
        return this.replies[pathname]?.() ?? Response.json({ ok: true });
      },
    };
  }

  crash(error?: Error) {
    this.running = false;
    if (error) this.exit.reject(error);
    else this.exit.resolve();
  }

  paths() {
    return this.requests.map(({ path }) => path);
  }
}

const gatewayStub = { updateVoiceState: vi.fn(), listeners: vi.fn(), status: vi.fn() };
const env = { DISCORD_GATEWAY: { getByName: () => gatewayStub } } as unknown as Env;
let container: FakeContainer;
let kv: Map<string, unknown>;
let alarm: number | null;
let pending: Promise<unknown>[];

function durableObjectState() {
  return {
    container,
    exports: { RadioCallback: (options: object) => ({ callback: options }) },
    storage: {
      kv: {
        get: (key: string) => kv.get(key),
        put: (key: string, value: unknown) => kv.set(key, structuredClone(value)),
        delete: (key: string) => kv.delete(key),
      },
      setAlarm: async (time: number) => {
        alarm = time;
      },
      deleteAlarm: async () => {
        alarm = null;
      },
    },
    waitUntil: (promise: Promise<unknown>) => pending.push(promise),
    blockConcurrencyWhile: (callback: () => Promise<unknown>) => callback(),
  } as unknown as DurableObjectState;
}

function createRadio() {
  return new Radio(durableObjectState(), env);
}

async function settle() {
  await Promise.all(pending);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout'] });
  container = new FakeContainer();
  kv = new Map();
  alarm = null;
  pending = [];
  spans.length = 0;
  gatewayStub.updateVoiceState.mockReset().mockResolvedValue(true);
  gatewayStub.listeners.mockReset().mockResolvedValue(1);
  gatewayStub.status.mockReset().mockResolvedValue({ started: true });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('Radio', () => {
  let radio: Radio;

  beforeEach(() => {
    radio = createRadio();
  });

  it('starts a container with the configured image, standard-1 instance, internet, and callback', async () => {
    expect(await radio.play('300', '400', STATION)).toBeUndefined();

    expect(container.interceptOutboundHttp).toHaveBeenCalledExactlyOnceWith('player.internal', {
      callback: { props: { guildId: '300' } },
    });
    expect(container.start).toHaveBeenCalledExactlyOnceWith({
      image: RADIO_IMAGE,
      instance: 'standard-1',
      enableInternet: true,
    });
    expect(container.requests).toEqual([
      { path: '/status', body: undefined },
      { path: '/play', body: { guildId: '300', channelId: '400', url: STATION.url } },
    ]);
    expect(alarm).toBe(Date.now() + 30_000);
  });

  it('traces each step of the boot, each container request, and the destroy', async () => {
    let probes = 0;
    container.replies['/status'] = () =>
      ++probes < 3 ? new Response(null, { status: 503 }) : Response.json({ active: true });

    const starting = radio.play('300', '400', STATION);
    await vi.runAllTimersAsync();
    await starting;
    await radio.stop();

    expect(spans.map((span) => span.name)).toEqual([
      'radio.boot',
      'container.interceptOutboundHttp',
      'container.start',
      'radio.watch',
      'container.health',
      'container /status',
      'container /status',
      'container /status',
      'container /play',
      'container.destroy',
    ]);
    expect(spans.find((span) => span.name === 'container.health')?.attributes).toEqual({
      attempts: 3,
    });
  });

  it('traces the voice events it passes to the container', async () => {
    await radio.play('300', '400', STATION);
    spans.length = 0;

    await radio.voiceEvent({ t: 'VOICE_SERVER_UPDATE', d: { guild_id: '300' } } as never);

    expect(spans.map((span) => span.name)).toEqual(['container /voice']);
  });

  it('starts one container for plays that arrive together', async () => {
    const results = await Promise.all([
      radio.play('300', '400', STATION),
      radio.play('300', '400', STATION),
    ]);

    expect(results).toEqual([undefined, undefined]);
    expect(container.start).toHaveBeenCalledOnce();
    expect(container.running).toBe(true);
  });

  it('switches stations in the same container', async () => {
    await radio.play('300', '400', STATION);

    await radio.play('300', '400', { name: 'Jazz FM', url: 'https://jazz.example/stream' });

    expect(container.start).toHaveBeenCalledOnce();
    expect(container.paths()).toEqual(['/status', '/play', '/play']);
  });

  it("passes on the container's reason and leaves when a station won't play", async () => {
    container.replies['/play'] = () =>
      Response.json({ error: "That station isn't streaming right now." });

    expect(await radio.play('300', '400', STATION)).toBe("That station isn't streaming right now.");
    expect(container.destroy).toHaveBeenCalledOnce();
    expect(gatewayStub.updateVoiceState).toHaveBeenCalledExactlyOnceWith(LEAVE);
    expect(alarm).toBeNull();
  });

  it('gives a general reason when the container crashes mid-request', async () => {
    container.replies['/play'] = () => new Response(null, { status: 500 });

    expect(await radio.play('300', '400', STATION)).toBe("The radio couldn't play that station.");
  });

  it('polls a booting container quickly at first, then backs off to every 250 ms', async () => {
    const probes: number[] = [];
    container.replies['/status'] = () => {
      probes.push(Date.now());
      return probes.length < 12
        ? new Response(null, { status: 503 })
        : Response.json({ active: true });
    };

    const starting = radio.play('300', '400', STATION);
    await vi.runAllTimersAsync();

    expect(await starting).toBeUndefined();
    const gaps = probes.slice(1).map((time, i) => time - probes[i]!);
    expect(gaps[0]).toBe(50);
    expect(gaps).toEqual([...gaps].sort((a, b) => a - b));
    expect(Math.max(...gaps)).toBe(250);
  });

  it('gives up on a container that never becomes healthy, and destroys it', async () => {
    container.replies['/status'] = () => new Response(null, { status: 503 });

    const starting = radio.play('300', '400', STATION);
    await vi.runAllTimersAsync();

    expect(await starting).toBe("The radio couldn't start. Try again in a minute.");
    expect(container.destroy).toHaveBeenCalledOnce();
    expect(container.running).toBe(false);
  });

  it('plays in a container started early without starting another', async () => {
    await radio.startEarly('300');

    expect(await radio.play('300', '400', STATION)).toBeUndefined();
    expect(container.start).toHaveBeenCalledOnce();
    expect(container.paths()).toEqual(['/status', '/play']);
  });

  it('starts one container for an early start and a play that arrive together', async () => {
    const [, result] = await Promise.all([
      radio.startEarly('300'),
      radio.play('300', '400', STATION),
      radio.startEarly('300'),
    ]);

    expect(result).toBeUndefined();
    expect(container.start).toHaveBeenCalledOnce();
  });

  it('leaves a container started early to the inactivity timeout', async () => {
    await radio.startEarly('300');

    expect(container.setInactivityTimeout).toHaveBeenCalledOnce();
    expect(alarm).toBeNull();
  });

  it('stays stopped while a container started early is running', async () => {
    await radio.startEarly('300');

    expect(container.running).toBe(true);
    expect(await radio.isPlaying()).toBe(false);
    expect(alarm).toBeNull();
  });

  it('starts nothing early while it is playing', async () => {
    kv.set('playing', { guildId: '300', channelId: '400', startedAt: Date.now() });

    await radio.startEarly('300');

    expect(container.start).not.toHaveBeenCalled();
  });

  it('destroys a container started early that never becomes healthy, so a play boots afresh', async () => {
    container.replies['/status'] = () => new Response(null, { status: 503 });
    const starting = radio.startEarly('300');
    await vi.runAllTimersAsync();
    await starting;

    expect(container.destroy).toHaveBeenCalledOnce();
    expect(container.running).toBe(false);
    expect(gatewayStub.updateVoiceState).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Radio early start failed', guildId: '300' }),
    );

    container.replies['/status'] = () => Response.json({ active: true });
    expect(await radio.play('300', '400', STATION)).toBeUndefined();
    expect(container.start).toHaveBeenCalledTimes(2);
  });

  it('boots afresh for a play that arrives while a failed early start is being destroyed', async () => {
    container.replies['/status'] = () => new Response(null, { status: 503 });
    const destroyed = Promise.withResolvers<void>();
    container.destroy.mockImplementationOnce(async () => {
      await destroyed.promise;
      container.crash(KILLED);
    });
    const starting = radio.startEarly('300');
    await vi.runAllTimersAsync();
    expect(container.destroy).toHaveBeenCalledOnce();

    container.replies['/status'] = () => Response.json({ active: true });
    const playing = radio.play('300', '400', STATION);
    destroyed.resolve();
    await starting;

    expect(await playing).toBeUndefined();
    expect(container.start).toHaveBeenCalledTimes(2);
    expect(container.running).toBe(true);
  });

  it('lets a container started early stop on its own without leaving voice', async () => {
    await radio.startEarly('300');

    container.crash();
    await settle();

    expect(gatewayStub.updateVoiceState).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalled();
  });

  it('reports whether it is playing', async () => {
    expect(await radio.isPlaying()).toBe(false);

    await radio.play('300', '400', STATION);
    expect(await radio.isPlaying()).toBe(true);

    await radio.stop();
    expect(await radio.isPlaying()).toBe(false);
  });

  it('stops: destroys the container and leaves the channel once', async () => {
    await radio.play('300', '400', STATION);

    expect(await radio.stop()).toBe(true);
    await settle();

    expect(container.destroy).toHaveBeenCalledOnce();
    expect(container.running).toBe(false);
    expect(gatewayStub.updateVoiceState).toHaveBeenCalledExactlyOnceWith(LEAVE);
    expect(alarm).toBeNull();
    expect(console.error).not.toHaveBeenCalled();
    expect(await radio.stop()).toBe(false);
  });

  it.each([
    ['exits', undefined, 'exited'],
    ['is killed', KILLED, expect.objectContaining({ message: KILLED.message })],
  ])(
    'leaves the channel and logs it when its container %s on its own',
    async (_, error, logged) => {
      await radio.play('300', '400', STATION);

      container.crash(error);
      await settle();

      expect(gatewayStub.updateVoiceState).toHaveBeenCalledExactlyOnceWith(LEAVE);
      expect(alarm).toBeNull();
      expect(console.error).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          message: 'Radio container stopped unexpectedly',
          guildId: '300',
          error: logged,
        }),
      );
    },
  );

  it('watches a container that kept running through a restart', async () => {
    container.start();
    kv.set('playing', { guildId: '300', channelId: '400', startedAt: Date.now() });

    createRadio();
    container.crash();

    await vi.waitFor(() =>
      expect(gatewayStub.updateVoiceState).toHaveBeenCalledExactlyOnceWith(LEAVE),
    );
    expect(container.setInactivityTimeout).toHaveBeenCalledOnce();
  });

  describe('voice events', () => {
    const state = {
      t: 'VOICE_STATE_UPDATE',
      d: { guild_id: '300', user_id: '100', channel_id: '401' },
    } as never;

    it('passes them to a running container, and follows the bot when it is moved', async () => {
      await radio.play('300', '400', STATION);

      await radio.voiceEvent(state);
      await radio.alarm();

      expect(container.requests.at(-2)).toEqual({ path: '/voice', body: state });
      expect(gatewayStub.listeners).toHaveBeenCalledExactlyOnceWith('300', '401');
    });

    it('drops them without a container', async () => {
      await radio.voiceEvent(state);

      expect(container.requests).toEqual([]);
    });
  });

  describe('watchdog', () => {
    beforeEach(async () => {
      await radio.play('300', '400', STATION);
    });

    it('keeps playing while someone listens', async () => {
      vi.advanceTimersByTime(30_000);

      await radio.alarm();

      expect(container.running).toBe(true);
      expect(alarm).toBe(Date.now() + 30_000);
    });

    it('keeps playing while the Gateway does not know who listens', async () => {
      gatewayStub.listeners.mockResolvedValue(null);
      vi.advanceTimersByTime(30_000);

      await radio.alarm();

      expect(container.running).toBe(true);
      expect(alarm).toBe(Date.now() + 30_000);
    });

    it('leaves once the Gateway has not known who listens for 5 minutes', async () => {
      gatewayStub.listeners.mockResolvedValue(null);
      for (let check = 0; check < 10; check++) {
        vi.advanceTimersByTime(30_000);
        await radio.alarm();
        expect(container.running).toBe(true);
      }

      vi.advanceTimersByTime(30_000);
      await radio.alarm();

      expect(container.running).toBe(false);
      expect(gatewayStub.updateVoiceState).toHaveBeenCalledExactlyOnceWith(LEAVE);
    });

    it('starts the 5 minutes again once the Gateway knows who listens', async () => {
      gatewayStub.listeners.mockResolvedValue(null);
      for (let check = 0; check < 9; check++) {
        vi.advanceTimersByTime(30_000);
        await radio.alarm();
      }
      gatewayStub.listeners.mockResolvedValueOnce(1);
      vi.advanceTimersByTime(30_000);
      await radio.alarm();

      for (let check = 0; check < 10; check++) {
        vi.advanceTimersByTime(30_000);
        await radio.alarm();
      }

      expect(container.running).toBe(true);
    });

    it('leaves as soon as it finds nobody listening', async () => {
      gatewayStub.listeners.mockResolvedValue(0);

      await radio.alarm();

      expect(container.running).toBe(false);
      expect(gatewayStub.updateVoiceState).toHaveBeenCalledExactlyOnceWith(LEAVE);
    });

    it('leaves when the container has given up on the voice connection or stream', async () => {
      container.replies['/status'] = () => Response.json({ active: false });

      await radio.alarm();

      expect(container.running).toBe(false);
    });

    it('leaves after 12 hours no matter what', async () => {
      vi.advanceTimersByTime(12 * 60 * 60 * 1_000);

      await radio.alarm();

      expect(container.running).toBe(false);
    });

    it('keeps watching when a check fails, since Cloudflare retries an alarm only six times', async () => {
      gatewayStub.listeners.mockRejectedValue(new Error('Gateway unavailable'));

      await radio.alarm();

      expect(container.running).toBe(true);
      expect(alarm).toBe(Date.now() + 30_000);
    });

    it('keeps watching to retry leaving when the Started Gateway is temporarily disconnected', async () => {
      gatewayStub.listeners.mockResolvedValue(0);
      gatewayStub.updateVoiceState.mockResolvedValue(false);
      gatewayStub.status.mockResolvedValue({ started: true });

      await radio.alarm();

      expect(container.running).toBe(false);
      expect(alarm).toBe(Date.now() + 30_000);
      expect(kv.get('playing')).toBeDefined();
    });

    it('clears its state without retrying when the Gateway is Stopped', async () => {
      gatewayStub.listeners.mockResolvedValue(0);
      gatewayStub.updateVoiceState.mockResolvedValue(false);
      gatewayStub.status.mockResolvedValue({ started: false });

      await radio.alarm();

      expect(alarm).toBeNull();
      expect(kv.get('playing')).toBeUndefined();
    });
  });
});

describe('RadioCallback', () => {
  function callback() {
    const ctx = { props: { guildId: '300' } };
    return new RadioCallback(ctx as unknown as ExecutionContext<{ guildId: string }>, env);
  }

  function post(payload: object) {
    return callback().fetch(
      new Request('http://player.internal/gateway', {
        method: 'POST',
        body: JSON.stringify(payload),
      }),
    );
  }

  const join = { guild_id: '300', channel_id: '400', self_mute: false, self_deaf: true };

  it("sends the container's voice state update through the Gateway", async () => {
    const response = await post({ op: 4, d: join });

    expect(response.status).toBe(204);
    expect(gatewayStub.updateVoiceState).toHaveBeenCalledExactlyOnceWith(join);
  });

  it('reports when the Gateway is not connected', async () => {
    gatewayStub.updateVoiceState.mockResolvedValue(false);

    expect((await post({ op: 4, d: join })).status).toBe(503);
  });

  it.each([
    ['another guild', { op: 4, d: { ...join, guild_id: '301' } }],
    ['another opcode', { op: 2, d: { token: 'stolen' } }],
  ])('refuses a payload for %s', async (_, payload) => {
    expect((await post(payload)).status).toBe(403);
    expect(gatewayStub.updateVoiceState).not.toHaveBeenCalled();
  });

  it('ignores anything but a POST to /gateway', async () => {
    const response = await callback().fetch(new Request('http://player.internal/'));

    expect(response.status).toBe(404);
  });
});

import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { createRadioServer } from '../voice/server.ts';

type Options = NonNullable<Parameters<typeof createRadioServer>[0]>;
type Spawn = NonNullable<Options['spawn']>;
type JoinVoiceChannel = NonNullable<Options['joinVoiceChannel']>;
type CreateAudioPlayer = NonNullable<Options['createAudioPlayer']>;

const NETWORK_PROTOCOLS = 'http,https,tcp,tls,crypto';
const JOIN_ERROR = "I couldn't join your voice channel. Check that I can connect and speak there.";
const STREAM_ERROR = "That station isn't streaming right now. Try another one.";
const STATION = { url: 'http://jking.cdnstream1.com/b22139_128mp3' };
const OTHER_STATION = { url: 'https://kexp-mp3-128.streamguys1.com/kexp128.mp3' };

class StatusEmitter extends EventEmitter {
  state: { status: string };

  constructor(status: string) {
    super();
    this.state = { status };
  }

  setStatus(status: string) {
    const previous = this.state;
    this.state = { status };
    this.emit('stateChange', previous, this.state);
    this.emit(status, previous, this.state);
  }
}

class FakeConnection extends StatusEmitter {
  joinConfig: { channelId: string };

  constructor(channelId: string) {
    super('signalling');
    this.joinConfig = { channelId };
  }

  get destroyed() {
    return this.state.status === 'destroyed';
  }

  override setStatus(status: string) {
    if (!this.destroyed) super.setStatus(status);
  }

  subscribe() {}

  rejoin({ channelId }: { channelId: string }) {
    this.joinConfig = { channelId };
  }

  destroy() {
    this.setStatus('destroyed');
  }
}

class FakePlayer extends StatusEmitter {
  constructor() {
    super('idle');
  }

  play() {
    this.setStatus('buffering');
  }

  stop() {
    this.setStatus('idle');
  }
}

class FakeFfmpeg extends EventEmitter {
  stdout = new PassThrough();
  args: string[];
  killed = false;
  onKill: () => void;

  constructor(args: string[], onKill: () => void) {
    super();
    this.args = args;
    this.onKill = onKill;
  }

  kill() {
    this.killed = true;
    this.onKill();
    return true;
  }
}

function valueAfter(args: readonly string[], flag: string) {
  return args[args.indexOf(flag) + 1];
}

function first<T>(items: T[], what: string): T {
  const [item] = items;
  if (!item) throw new Error(`no ${what} was created`);
  return item;
}

function listen(server: Server) {
  return new Promise<number>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
  });
}

async function startRadio({ readyTimeoutMs = 1_000, audioTimeoutMs = 1_000 } = {}) {
  const events: string[] = [];
  const connections: FakeConnection[] = [];
  const ffmpegs: FakeFfmpeg[] = [];
  const player = new FakePlayer();
  const clock = { now: 0 };
  const callbacks: unknown[] = [];
  const server = createRadioServer({
    readyTimeoutMs,
    audioTimeoutMs,
    now: () => clock.now,
    fetch: (async (_url: string, init: RequestInit) => {
      callbacks.push(JSON.parse(init.body as string));
      return new Response(null, { status: 204 });
    }) as typeof fetch,
    createAudioPlayer: (() => player) as unknown as CreateAudioPlayer,
    joinVoiceChannel: ((config: {
      guildId: string;
      channelId: string;
      adapterCreator: (methods: object) => { sendPayload: (payload: object) => boolean };
    }) => {
      clock.now += 5;
      config
        .adapterCreator({})
        .sendPayload({ op: 4, d: { guild_id: config.guildId, channel_id: config.channelId } });
      const connection = new FakeConnection(config.channelId);
      connections.push(connection);
      return connection;
    }) as unknown as JoinVoiceChannel,
    spawn: ((_command: string, args: string[], _options: SpawnOptions) => {
      clock.now += 20;
      const url = valueAfter(args, '-i') ?? '';
      const ffmpeg = new FakeFfmpeg(args, () => events.push(`kill ${url}`));
      events.push(`spawn ${url}`);
      ffmpegs.push(ffmpeg);
      return ffmpeg as unknown as ChildProcess;
    }) as unknown as Spawn,
  });
  const port = await listen(server);
  servers.push(server);

  const request = (path: string, init?: RequestInit) => {
    const reply = fetch(`http://127.0.0.1:${port}${path}`, init).then((response) =>
      response.json(),
    );
    reply.catch(() => undefined);
    return reply;
  };

  return {
    events,
    connections,
    ffmpegs,
    player,
    clock,
    callbacks,
    connection: () => first(connections, 'voice connection'),
    ffmpeg: () => first(ffmpegs, 'ffmpeg process'),
    play: (station: { url: string }) =>
      request('/play', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ guildId: '300', channelId: '100', url: station.url }),
      }),
    status: () => request('/status'),
  };
}

type Radio = Awaited<ReturnType<typeof startRadio>>;

async function playStation(radio: Radio, station: { url: string }) {
  const reply = radio.play(station);
  await vi.waitFor(() => expect(radio.connections).toHaveLength(1));
  radio.connection().setStatus('ready');
  await vi.waitFor(() => expect(radio.ffmpegs).toHaveLength(1));
  radio.player.setStatus('playing');
  return reply;
}

const servers: Server[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

describe('radio voice container /play', () => {
  it('replies without an error once the voice connection is ready and the station plays', async () => {
    const radio = await startRadio();
    expect(await playStation(radio, STATION)).toEqual({});
  });

  it('starts the station stream while the voice connection is still negotiating', async () => {
    const radio = await startRadio();
    const reply = radio.play(STATION);
    await vi.waitFor(() => expect(radio.ffmpegs).toHaveLength(1));
    radio.connection().setStatus('ready');
    radio.player.setStatus('playing');
    expect(await reply).toEqual({});
  });

  it('reads the station only over network protocols', async () => {
    const radio = await startRadio();
    await playStation(radio, STATION);
    const args = radio.ffmpeg().args;
    expect(valueAfter(args, '-protocol_whitelist')).toBe(NETWORK_PROTOCOLS);
    expect(valueAfter(args, '-i')).toBe(STATION.url);
  });

  it('kills the spawned ffmpeg and destroys the connection when the voice connection never becomes ready', async () => {
    const radio = await startRadio({ readyTimeoutMs: 10 });
    expect(await radio.play(STATION)).toEqual({ error: JOIN_ERROR });
    expect(radio.ffmpeg().killed).toBe(true);
    expect(radio.connection().destroyed).toBe(true);
    expect(await radio.status()).toEqual({ active: false });
  });

  it('answers with the station error when the stream ends before voice is ready', async () => {
    const radio = await startRadio({ audioTimeoutMs: 10 });
    const reply = radio.play(STATION);
    await vi.waitFor(() => expect(radio.ffmpegs).toHaveLength(1));
    radio.player.setStatus('idle');
    radio.connection().setStatus('ready');
    expect(await reply).toEqual({ error: STREAM_ERROR });
    expect(radio.ffmpeg().killed).toBe(true);
    expect(radio.connection().destroyed).toBe(true);
  });

  it('kills the station stream and destroys the connection when the station never plays', async () => {
    const radio = await startRadio({ audioTimeoutMs: 10 });
    const reply = radio.play(STATION);
    await vi.waitFor(() => expect(radio.connections).toHaveLength(1));
    radio.connection().setStatus('ready');
    expect(await reply).toEqual({ error: STREAM_ERROR });
    expect(radio.ffmpeg().killed).toBe(true);
    expect(radio.connection().destroyed).toBe(true);
    expect(await radio.status()).toEqual({ active: false });
  });

  it('stops the playing station before starting the next one, which then plays', async () => {
    const radio = await startRadio();
    expect(await playStation(radio, STATION)).toEqual({});

    const reply = radio.play(OTHER_STATION);
    await vi.waitFor(() => expect(radio.ffmpegs).toHaveLength(2));
    radio.player.setStatus('playing');

    expect(await reply).toEqual({});
    expect(radio.events).toEqual([
      `spawn ${STATION.url}`,
      `kill ${STATION.url}`,
      `spawn ${OTHER_STATION.url}`,
    ]);
    expect(radio.ffmpegs[1]?.killed).toBe(false);
  });
});

describe('radio voice container voice-state callback', () => {
  it("posts the voice adapter's voice-state payload to the Gateway callback", async () => {
    const radio = await startRadio();

    await playStation(radio, STATION);

    expect(radio.callbacks).toEqual([{ op: 4, d: { guild_id: '300', channel_id: '100' } }]);
  });
});

describe('radio voice container play timings', () => {
  function loggedTimings() {
    const line = vi
      .mocked(console.log)
      .mock.calls.map(([entry]) => String(entry))
      .find((entry) => entry.includes('Play timings'));
    return line && JSON.parse(line);
  }

  it('logs each step of a play in milliseconds since the request arrived', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const radio = await startRadio();
    radio.clock.now = 10_000;

    const reply = radio.play(STATION);
    await vi.waitFor(() => expect(radio.ffmpegs).toHaveLength(1));
    radio.clock.now = 10_600;
    radio.connection().setStatus('ready');
    radio.clock.now = 11_250;
    radio.player.setStatus('playing');
    await reply;

    expect(loggedTimings()).toEqual({
      message: 'Play timings (ms)',
      joinStarted: 0,
      voiceStateSent: 5,
      ffmpegSpawned: 25,
      voiceReady: 600,
      playerPlaying: 1_250,
    });
  });

  it('logs the steps a play reached when voice never becomes ready', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const radio = await startRadio({ readyTimeoutMs: 10 });

    expect(await radio.play(STATION)).toEqual({ error: JOIN_ERROR });

    expect(loggedTimings()).toEqual({
      message: 'Play timings (ms)',
      joinStarted: 0,
      voiceStateSent: 5,
      ffmpegSpawned: 25,
    });
  });
});

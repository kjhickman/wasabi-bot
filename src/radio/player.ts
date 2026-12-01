import { DurableObject, tracing, WorkerEntrypoint } from 'cloudflare:workers';
import {
  GatewayDispatchEvents,
  GatewayOpcodes,
  type GatewayVoiceServerUpdateDispatch,
  type GatewayVoiceStateUpdate,
  type GatewayVoiceStateUpdateDispatch,
} from 'discord-api-types/v10';
import type { Env } from '../env.ts';
import { log } from '../log.ts';
import { gateway } from '../gateway/stub.ts';

const PORT = 8080;
const CALLBACK_HOST = 'player.internal';
const WATCHDOG_MS = 30_000;
const START_TIMEOUT_MS = 30_000;
const REQUEST_TIMEOUT_MS = 5_000;
const PLAY_TIMEOUT_MS = 60_000;
const INACTIVITY_TIMEOUT_MS = 2 * 60 * 1_000;
const MAX_PLAY_MS = 12 * 60 * 60 * 1_000;
const START_FAILED = "The radio couldn't start. Try again in a minute.";
const PLAY_FAILED = "The radio couldn't play that station.";

export interface Station {
  name: string;
  url: string;
}

interface Playing {
  guildId: string;
  channelId: string;
  startedAt: number;
}

async function leaveVoice(env: Env, guildId: string) {
  const sent = await gateway(env).updateVoiceState({
    guild_id: guildId,
    channel_id: null,
    self_mute: false,
    self_deaf: false,
  });
  if (!sent && (await gateway(env).status()).started) {
    throw new Error('Gateway is not connected.');
  }
}

export class Radio extends DurableObject<Env> {
  private booting: Promise<void> | undefined;
  private intentionalStop = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    if (ctx.container?.running) void ctx.blockConcurrencyWhile(() => this.watch());
  }

  async play(guildId: string, channelId: string, station: Station): Promise<string | undefined> {
    try {
      await this.boot(guildId);
    } catch (error) {
      log.error('Radio container failed to start', { guildId, error });
      await this.shutDown(guildId).catch(() => {});
      return START_FAILED;
    }
    const response = await this.request(
      '/play',
      { guildId, channelId, url: station.url },
      PLAY_TIMEOUT_MS,
    ).catch((error: unknown) => {
      log.error('Radio play request failed', { guildId, error });
      return undefined;
    });
    const reason = response?.ok ? (await response.json<{ error?: string }>()).error : PLAY_FAILED;
    if (reason) {
      await this.shutDown(guildId).catch(async () => {
        this.save({ guildId, channelId, startedAt: this.playing?.startedAt ?? Date.now() });
        await this.ctx.storage.setAlarm(Date.now() + WATCHDOG_MS);
      });
      return reason;
    }
    this.save({ guildId, channelId, startedAt: this.playing?.startedAt ?? Date.now() });
    await this.ctx.storage.setAlarm(Date.now() + WATCHDOG_MS);
    return undefined;
  }

  async stop() {
    const playing = this.playing;
    await this.shutDown(playing?.guildId);
    return playing !== null;
  }

  async voiceEvent(packet: GatewayVoiceStateUpdateDispatch | GatewayVoiceServerUpdateDispatch) {
    if (!this.ctx.container?.running) return;
    const playing = this.playing;
    if (playing && packet.t === GatewayDispatchEvents.VoiceStateUpdate && packet.d.channel_id) {
      this.save({ ...playing, channelId: packet.d.channel_id });
    }
    await this.request('/voice', packet).catch((error: unknown) =>
      log.error('Radio voice event failed', { guildId: packet.d.guild_id, error }),
    );
  }

  override async alarm() {
    try {
      await this.check();
    } catch (error) {
      log.error('Radio watchdog failed', { guildId: this.playing?.guildId, error });
      if (this.playing) await this.ctx.storage.setAlarm(Date.now() + WATCHDOG_MS);
    }
  }

  private async check() {
    const playing = this.playing;
    if (!playing || !this.ctx.container?.running) {
      await this.stop();
      return;
    }
    const status = await this.request('/status').then(
      (response) => response.json<{ active: boolean }>(),
      () => undefined,
    );
    const listeners = await gateway(this.env).listeners(playing.guildId, playing.channelId);
    const now = Date.now();
    if (!status?.active || listeners === 0 || now - playing.startedAt >= MAX_PLAY_MS) {
      await this.stop();
      return;
    }
    await this.ctx.storage.setAlarm(now + WATCHDOG_MS);
  }

  private boot(guildId: string) {
    this.booting ??= this.startContainer(guildId).finally(() => {
      this.booting = undefined;
    });
    return this.booting;
  }

  private async startContainer(guildId: string) {
    if (this.ctx.container!.running) return;
    await tracing.enterSpan('radio.boot', () => this.launch(guildId));
  }

  private async launch(guildId: string) {
    const container = this.ctx.container!;
    const image = container.images['radio'];
    if (!image) throw new Error('Radio container image is not configured.');
    this.intentionalStop = false;
    await container.interceptOutboundHttp(
      CALLBACK_HOST,
      this.ctx.exports.RadioCallback({ props: { guildId } }),
    );
    container.start({ image, instance: 'standard-1', enableInternet: true });
    await this.watch();
    const deadline = Date.now() + START_TIMEOUT_MS;
    while (
      !(await this.request('/status').then(
        (response) => response.ok,
        () => false,
      ))
    ) {
      if (!container.running || Date.now() > deadline) {
        throw new Error('The container did not become healthy.');
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  private async shutDown(guildId: string | undefined) {
    this.intentionalStop = true;
    const container = this.ctx.container!;
    if (container.running) await container.destroy();
    if (guildId) await leaveVoice(this.env, guildId);
    this.ctx.storage.kv.delete('playing');
    await this.ctx.storage.deleteAlarm();
  }

  private async watch() {
    const container = this.ctx.container!;
    await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
    this.ctx.waitUntil(
      container.monitor().then(
        () => this.containerExited('exited'),
        (error: unknown) => this.containerExited(error),
      ),
    );
  }

  private async containerExited(reason: unknown) {
    const playing = this.playing;
    if (!playing || this.intentionalStop) return;
    log.error('Radio container stopped unexpectedly', { guildId: playing.guildId, error: reason });
    await this.shutDown(playing.guildId).catch(async (error: unknown) => {
      log.error('Radio cleanup after exit failed', { guildId: playing.guildId, error });
      if (this.playing) await this.ctx.storage.setAlarm(Date.now() + WATCHDOG_MS);
    });
  }

  private request(path: string, body?: unknown, timeoutMs = REQUEST_TIMEOUT_MS) {
    return this.ctx.container!.getTcpPort(PORT).fetch(`http://container${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      ...(body !== undefined && {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  private get playing() {
    return this.ctx.storage.kv.get<Playing>('playing') ?? null;
  }

  private save(playing: Playing) {
    this.ctx.storage.kv.put('playing', playing);
  }
}

export class RadioPlayer extends DurableObject<Env> {
  private stopping: Promise<boolean> | undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    if (ctx.container?.running) {
      const stopOnExit = () => {
        if (this.stopping) return undefined;
        return this.stop().catch((error: unknown) => {
          log.error('RadioPlayer shutdown failed', { guildId: this.playing?.guildId, error });
          if (this.playing) return this.ctx.storage.setAlarm(Date.now() + WATCHDOG_MS);
          return undefined;
        });
      };
      this.ctx.waitUntil(ctx.container.monitor().then(stopOnExit, stopOnExit));
    }
  }

  stop() {
    this.stopping ??= this.windDown().finally(() => {
      this.stopping = undefined;
    });
    return this.stopping;
  }

  override async alarm() {
    try {
      await this.stop();
    } catch (error) {
      log.error('RadioPlayer shutdown failed', { guildId: this.playing?.guildId, error });
      if (this.playing) await this.ctx.storage.setAlarm(Date.now() + WATCHDOG_MS);
    }
  }

  private async windDown() {
    const playing = this.playing;
    const container = this.ctx.container;
    if (container?.running) await container.destroy();
    if (playing) await leaveVoice(this.env, playing.guildId);
    this.ctx.storage.kv.delete('playing');
    await this.ctx.storage.deleteAlarm();
    return playing !== null;
  }

  private get playing() {
    return this.ctx.storage.kv.get<Playing>('playing') ?? null;
  }
}

export class RadioCallback extends WorkerEntrypoint<Env, { guildId: string }> {
  override async fetch(request: Request) {
    if (request.method !== 'POST' || new URL(request.url).pathname !== '/gateway') {
      return new Response('Not found', { status: 404 });
    }
    const payload = await request.json<GatewayVoiceStateUpdate>();
    if (
      payload.op !== GatewayOpcodes.VoiceStateUpdate ||
      payload.d.guild_id !== this.ctx.props.guildId
    ) {
      return new Response('Forbidden', { status: 403 });
    }
    const sent = await gateway(this.env).updateVoiceState(payload.d);
    return new Response(null, { status: sent ? 204 : 503 });
  }
}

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
const STATUS_POLL_START_MS = 50;
const STATUS_POLL_MAX_MS = 250;
const REQUEST_TIMEOUT_MS = 5_000;
const PLAY_TIMEOUT_MS = 60_000;
const INACTIVITY_TIMEOUT_MS = 2 * 60 * 1_000;
const MAX_PLAY_MS = 12 * 60 * 60 * 1_000;
const UNKNOWN_LISTENERS_MS = 5 * 60 * 1_000;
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
  listenersUnknownSince?: number | undefined;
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
  private destroying: Promise<void> | undefined;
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
      await this.shutDown(guildId).catch(() => this.scheduleWatchdog(guildId, channelId));
      return reason;
    }
    await this.scheduleWatchdog(guildId, channelId);
    return undefined;
  }

  async startEarly(guildId: string) {
    if (this.playing) return;
    try {
      await this.boot(guildId);
    } catch (error) {
      log.error('Radio early start failed', { guildId, error });
      await this.destroyContainer().catch(() => {});
    }
  }

  async stop() {
    const playing = this.playing;
    await this.shutDown(playing?.guildId);
    return playing !== null;
  }

  isPlaying() {
    return this.playing !== null;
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
    const listenersUnknownSince =
      listeners === null ? (playing.listenersUnknownSince ?? now) : undefined;
    if (
      !status?.active ||
      listeners === 0 ||
      now - playing.startedAt >= MAX_PLAY_MS ||
      (listenersUnknownSince !== undefined && now - listenersUnknownSince >= UNKNOWN_LISTENERS_MS)
    ) {
      await this.stop();
      return;
    }
    this.save({ ...playing, listenersUnknownSince });
    await this.ctx.storage.setAlarm(now + WATCHDOG_MS);
  }

  private boot(guildId: string) {
    this.booting ??= this.startContainer(guildId).finally(() => {
      this.booting = undefined;
    });
    return this.booting;
  }

  private async startContainer(guildId: string) {
    await this.destroying;
    if (this.ctx.container!.running) return;
    await tracing.enterSpan('radio.boot', () => this.launch(guildId));
  }

  private async launch(guildId: string) {
    const container = this.ctx.container!;
    const image = container.images['radio'];
    if (!image) throw new Error('Radio container image is not configured.');
    this.intentionalStop = false;
    await tracing.enterSpan('container.interceptOutboundHttp', () =>
      container.interceptOutboundHttp(
        CALLBACK_HOST,
        this.ctx.exports.RadioCallback({ props: { guildId } }),
      ),
    );
    tracing.enterSpan('container.start', () =>
      container.start({ image, instance: 'standard-1', enableInternet: true }),
    );
    await this.watch();
    await tracing.enterSpan('container.health', (span) => this.awaitHealthy(span));
  }

  private async awaitHealthy(span: Span) {
    const container = this.ctx.container!;
    const deadline = Date.now() + START_TIMEOUT_MS;
    let pollMs = STATUS_POLL_START_MS;
    for (let attempts = 1; ; attempts++) {
      span.setAttribute('attempts', attempts);
      const healthy = await this.request('/status').then(
        (response) => response.ok,
        () => false,
      );
      if (healthy) return;
      if (!container.running || Date.now() > deadline) {
        throw new Error('The container did not become healthy.');
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
      pollMs = Math.min(pollMs * 1.5, STATUS_POLL_MAX_MS);
    }
  }

  private destroyContainer() {
    this.intentionalStop = true;
    const container = this.ctx.container!;
    if (!container.running) return this.destroying ?? Promise.resolve();
    this.destroying ??= tracing
      .enterSpan('container.destroy', () => container.destroy())
      .finally(() => {
        this.destroying = undefined;
      });
    return this.destroying;
  }

  private async shutDown(guildId: string | undefined) {
    await this.destroyContainer();
    if (guildId) await leaveVoice(this.env, guildId);
    this.ctx.storage.kv.delete('playing');
    await this.ctx.storage.deleteAlarm();
  }

  private watch() {
    return tracing.enterSpan('radio.watch', () => this.monitor());
  }

  private async monitor() {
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
    return tracing.enterSpan(`container ${path}`, () => this.send(path, body, timeoutMs));
  }

  private send(path: string, body: unknown, timeoutMs: number) {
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

  private async scheduleWatchdog(guildId: string, channelId: string) {
    this.save({ guildId, channelId, startedAt: this.playing?.startedAt ?? Date.now() });
    await this.ctx.storage.setAlarm(Date.now() + WATCHDOG_MS);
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

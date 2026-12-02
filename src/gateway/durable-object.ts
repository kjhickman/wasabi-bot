import { DurableObject } from 'cloudflare:workers';
import {
  GatewayDispatchEvents,
  Routes,
  type APIUser,
  type GatewayVoiceStateUpdateData,
  type RESTGetAPIGatewayBotResult,
  type RESTGetCurrentApplicationResult,
} from 'discord-api-types/v10';
import { Histories } from '../chat/history.ts';
import { replyToMessage } from '../chat/index.ts';
import { commands, messageCommands } from '../commands/index.ts';
import { createRunner } from '../commands/runner.ts';
import { discordFetch, messageReader } from '../discord.ts';
import { commandEnv, type CommandEnv, type Env } from '../env.ts';
import { log } from '../log.ts';
import { createOpenAI, type OpenAIClient } from '../openai.ts';
import { claim, migrate, prune } from '../storage.ts';
import { createUsage } from '../usage.ts';
import {
  FATAL_CLOSE_CODES,
  GatewayConnection,
  RESUMABLE_CLOSE_CODE,
  type Session,
} from './connection.ts';
import { asksBot, type AsksBotEvent } from './events.ts';
import { handleInteraction } from './interactions.ts';
import { gateway } from './stub.ts';
import { applyVoiceEvent, countListeners } from './voice-states.ts';

const WATCHDOG_MS = 30_000;
const MAX_BACKOFF_MS = 5 * 60 * 1_000;
const DISCOVERY_TIMEOUT_MS = 5_000;
const COMMAND_SYNC_TIMEOUT_MS = 10_000;
const MIN_RATE_LIMIT_WAIT_MS = 60_000;
const SESSION_START_RESERVE = 5;
const FAILURES_BEFORE_NEW_SESSION = 3;
const COMMANDS = JSON.stringify(
  [...commands, ...messageCommands].map((command) => command.definition),
);

interface Lifecycle {
  started: boolean;
  stopAt: number | null;
  session: Session | null;
  retryAt: number;
  failures: number;
  identifyAfter: number;
  error: string | null;
}

export class DiscordGateway extends DurableObject<Env> {
  protected readonly identifyCooldownMs: number = 6_000;
  protected readonly retryBaseMs: number = 1_000;
  protected readonly stagingTimeLimitMs: number = 2 * 60 * 60 * 1_000;
  private lifecycle: Lifecycle;
  protected connection: GatewayConnection | undefined;
  private connecting: Promise<void> | undefined;
  private generation = 0;
  private lastEvent: string | null = null;
  private commandsError: string | null = null;
  private readonly openai: OpenAIClient | undefined;
  private readonly histories: Histories;
  private readonly commandsEnv: CommandEnv;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.openai = createOpenAI(env);
    this.histories = new Histories(messageReader(env.DISCORD_BOT_TOKEN ?? ''));
    this.commandsEnv = commandEnv(env, ctx.storage.sql);
    this.lifecycle = ctx.storage.kv.get<Lifecycle>('lifecycle') ?? {
      started: env.GATEWAY_MODE === 'prod',
      stopAt: null,
      session: null,
      retryAt: 0,
      failures: 0,
      identifyAfter: 0,
      error: null,
    };
    migrate(ctx.storage.sql);
  }

  status() {
    const { retryAt, stopAt, error } = this.lifecycle;
    return {
      mode: this.env.GATEWAY_MODE,
      version: this.env.VERSION ?? null,
      started: this.lifecycle.started,
      connected: this.connection?.connected ?? false,
      retryAt: retryAt > Date.now() ? new Date(retryAt).toISOString() : null,
      stopAt: stopAt === null ? null : new Date(stopAt).toISOString(),
      lastHeartbeatAck: this.connection?.lastAck ?? null,
      lastEvent: this.lastEvent,
      error,
      commandsError: this.commandsError,
    };
  }

  async start() {
    this.update({ started: true, stopAt: this.timeLimit(), retryAt: 0, failures: 0, error: null });
    return this.ensureConnected();
  }

  async stop() {
    await this.stopWith(null);
    return this.status();
  }

  updateVoiceState(data: GatewayVoiceStateUpdateData) {
    if (!this.connection?.connected) return false;
    this.connection.updateVoiceState(data);
    return true;
  }

  listeners(guildId: string, channelId: string) {
    const botId = this.lifecycle.session?.user.id ?? '';
    return countListeners(this.ctx.storage.sql, guildId, channelId, botId);
  }

  async dispatch(packet: AsksBotEvent, bot: APIUser) {
    const { sql } = this.ctx.storage;
    if (!claim(sql, packet.d.id)) return;
    const usage = createUsage(sql, this.openai);
    const runner = createRunner(this.commandsEnv, usage);
    if (packet.t === GatewayDispatchEvents.InteractionCreate) {
      await handleInteraction(packet.d, { runner });
      return;
    }
    const token = this.env.DISCORD_BOT_TOKEN ?? '';
    await replyToMessage(packet.d, { bot, token, usage, runner, histories: this.histories });
  }

  async ensureConnected() {
    if (!this.lifecycle.started) return this.status();
    if (this.lifecycle.stopAt !== null && Date.now() >= this.lifecycle.stopAt) {
      log.info('Gateway reached its time limit');
      await this.stopWith(null);
      return this.status();
    }
    const token = this.env.DISCORD_BOT_TOKEN;
    if (!token || !this.env.GATEWAY_CONTROL_TOKEN) {
      await this.stopWith(
        'Set DISCORD_BOT_TOKEN and GATEWAY_CONTROL_TOKEN before starting the Gateway.',
      );
      return this.status();
    }
    this.save();
    await this.armAlarm();
    if (!this.lifecycle.started) return this.status();
    this.ctx.waitUntil(this.syncCommands(token));
    if (this.connection && !this.connection.alive) {
      log.warn('Gateway connection died without closing');
      this.retry();
    }
    if (this.connecting || this.connection || this.lifecycle.retryAt > Date.now()) {
      return this.status();
    }
    const attempt = this.attemptConnection(token).finally(() => {
      if (this.connecting === attempt) this.connecting = undefined;
    });
    this.connecting = attempt;
    this.ctx.waitUntil(attempt);
    return this.status();
  }

  override async alarm() {
    try {
      prune(this.ctx.storage.sql);
      await this.ensureConnected();
    } catch (error) {
      log.error('Gateway alarm failed', { error });
      if (this.lifecycle.started) await this.armAlarm();
    }
  }

  private timeLimit() {
    return this.env.GATEWAY_MODE === 'staging' ? Date.now() + this.stagingTimeLimitMs : null;
  }

  private save() {
    this.ctx.storage.kv.put('lifecycle', this.lifecycle);
  }

  private update(changes: Partial<Lifecycle>) {
    Object.assign(this.lifecycle, changes);
    this.save();
  }

  private async stopWith(error: string | null) {
    if (error) log.error('Gateway stopped itself', { reason: error });
    else log.info('Gateway stopped');
    this.update({ started: false, stopAt: null, session: null, retryAt: 0, error });
    this.disconnect();
    await this.ctx.storage.deleteAlarm();
  }

  private disconnect(closeCode?: number) {
    this.generation++;
    this.connecting = undefined;
    this.connection?.close(closeCode);
    this.connection = undefined;
    this.histories.disconnected();
  }

  private retry() {
    this.disconnect(RESUMABLE_CLOSE_CODE);
    const failures = ++this.lifecycle.failures;
    if (failures >= FAILURES_BEFORE_NEW_SESSION) this.lifecycle.session = null;
    const backoff = Math.min(MAX_BACKOFF_MS, this.retryBaseMs * 2 ** failures);
    this.lifecycle.retryAt = Math.max(this.lifecycle.retryAt, Date.now() + backoff);
    this.lifecycle.error ??= 'Gateway disconnected; reconnect scheduled.';
    this.save();
    this.ctx.waitUntil(this.armAlarm());
  }

  private async syncCommands(token: string) {
    if (this.ctx.storage.kv.get('commands') === COMMANDS) return;
    try {
      const signal = AbortSignal.timeout(COMMAND_SYNC_TIMEOUT_MS);
      const application = await discordFetch(Routes.currentApplication(), { token, signal });
      if (!application.ok) throw new Error(`HTTP ${application.status}`);
      const { id } = await application.json<RESTGetCurrentApplicationResult>();
      const response = await discordFetch(Routes.applicationCommands(id), {
        token,
        signal,
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: COMMANDS,
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}: ${await response.text()}`);
      this.ctx.storage.kv.put('commands', COMMANDS);
      this.commandsError = null;
    } catch (error) {
      this.commandsError = `Command sync failed: ${error instanceof Error ? error.message : String(error)}`;
      log.error('Command sync failed', { error });
    }
  }

  private async armAlarm() {
    const current = await this.ctx.storage.getAlarm();
    const { retryAt } = this.lifecycle;
    let next = Date.now() + WATCHDOG_MS;
    if (retryAt > Date.now()) next = Math.min(next, retryAt);
    if (current === null || current > next) await this.ctx.storage.setAlarm(next);
  }

  private async attemptConnection(token: string) {
    const generation = this.generation;
    const stale = () => generation !== this.generation || !this.lifecycle.started;
    try {
      const response = await discordFetch(Routes.gatewayBot(), {
        token,
        signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
      });
      if (stale()) return;
      if (response.status === 401 || response.status === 403) {
        return await this.stopWith(
          `Discord rejected Gateway discovery (${response.status}); check DISCORD_BOT_TOKEN.`,
        );
      }
      if (response.status === 429) {
        const retryAfter = Number(response.headers.get('Retry-After'));
        this.lifecycle.retryAt =
          Date.now() +
          Math.max(MIN_RATE_LIMIT_WAIT_MS, Number.isFinite(retryAfter) ? retryAfter * 1_000 : 0);
      }
      if (!response.ok) {
        log.warn('Gateway discovery failed', { status: response.status });
        return this.retry();
      }

      const gateway = await response.json<RESTGetAPIGatewayBotResult>();
      if (stale()) return;
      if (gateway.shards > 1) {
        return await this.stopWith(
          'Discord recommends multiple shards; this deployment supports one shard.',
        );
      }
      const { session, identifyAfter } = this.lifecycle;
      if (!session && gateway.session_start_limit.remaining <= SESSION_START_RESERVE) {
        this.lifecycle.retryAt = Date.now() + gateway.session_start_limit.reset_after;
        this.lifecycle.error = 'Waiting for the Discord session-start allowance to reset.';
        log.warn('Gateway is out of session starts', { ...gateway.session_start_limit });
        return this.retry();
      }
      if (!session && identifyAfter > Date.now()) {
        this.lifecycle.retryAt = identifyAfter;
        return this.retry();
      }
      this.connection = this.open(token, session?.resumeGatewayUrl ?? gateway.url, session);
    } catch (error) {
      if (stale()) return;
      log.warn('Gateway connection attempt failed', { error });
      this.retry();
    }
  }

  private open(token: string, url: string, session: Session | null) {
    const connection: GatewayConnection = new GatewayConnection({
      token,
      url,
      session,
      onIdentify: () => {
        this.update({ identifyAfter: Date.now() + this.identifyCooldownMs });
      },
      onDispatch: (packet) => {
        if (!this.lifecycle.started) return;
        const { session } = connection;
        this.lastEvent = packet.t;
        this.lifecycle.session = session;
        if (
          packet.t === GatewayDispatchEvents.Ready ||
          packet.t === GatewayDispatchEvents.Resumed
        ) {
          log.info(packet.t === GatewayDispatchEvents.Ready ? 'Gateway ready' : 'Gateway resumed', {
            afterFailures: this.lifecycle.failures,
          });
          this.update({ failures: 0, retryAt: 0, error: null });
        }
        if (!session) return;
        const { user } = session;
        this.histories.apply(packet);
        this.ctx.waitUntil(
          applyVoiceEvent(packet, {
            sql: this.ctx.storage.sql,
            botId: user.id,
            radio: this.env.RADIO,
          }),
        );
        if (asksBot(packet, user)) this.ctx.waitUntil(gateway(this.env).dispatch(packet, user));
      },
      onClose: (code, resumable, reason) => {
        if (!this.lifecycle.started) return;
        if (FATAL_CLOSE_CODES.has(code)) {
          void this.stopWith(
            `Discord closed the Gateway (${code}); check the bot token, intents, and shard configuration, then start it again.`,
          );
          return;
        }
        if (!resumable) this.lifecycle.session = null;
        this.retry();
        const { failures, retryAt } = this.lifecycle;
        log.warn('Gateway disconnected', { code, reason, resumable, failures, retryAt });
      },
      onReconnect: () => {
        if (!this.lifecycle.started) return;
        log.info("Gateway reconnecting at Discord's request");
        this.disconnect(RESUMABLE_CLOSE_CODE);
        this.ctx.waitUntil(this.ensureConnected());
      },
    });
    return connection;
  }
}

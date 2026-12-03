import { DurableObject } from 'cloudflare:workers';
import {
  Routes,
  type APIUser,
  type GatewayVoiceStateUpdateData,
  type RESTGetCurrentApplicationResult,
} from 'discord-api-types/v10';
import { commands, messageCommands } from '../commands/index.ts';
import { discordFetch } from '../discord.ts';
import type { Env } from '../env.ts';
import { log } from '../log.ts';
import { createOpenAI } from '../openai.ts';
import { migrate, prune } from '../storage.ts';
import { createEvents, type AsksBotEvent, type Events } from './events.ts';
import { createLifecycle, type Lifecycle, type LifecycleStatus } from './lifecycle.ts';
import { gateway } from './stub.ts';

const COMMAND_SYNC_TIMEOUT_MS = 10_000;
const COMMANDS = JSON.stringify(
  [...commands, ...messageCommands].map((command) => command.definition),
);

export class DiscordGateway extends DurableObject<Env> {
  private commandsError: string | null = null;
  private readonly events: Events;
  private readonly lifecycle: Lifecycle;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const events = createEvents({
      sql: ctx.storage.sql,
      env,
      openai: createOpenAI(env),
      redispatch: (packet, bot) => gateway(env).dispatch(packet, bot),
    });
    this.events = events;
    this.lifecycle = createLifecycle({
      storage: ctx.storage,
      env,
      waitUntil: (promise) => ctx.waitUntil(promise),
      received: (packet, bot) => ctx.waitUntil(events.receive(packet, bot)),
      dropped: () => events.disconnected(),
    });
    migrate(ctx.storage.sql);
  }

  status() {
    return this.withCommands(this.lifecycle.status());
  }

  async start() {
    return this.afterTick(await this.lifecycle.start());
  }

  async stop() {
    return this.withCommands(await this.lifecycle.stop());
  }

  async ensureConnected() {
    return this.afterTick(await this.lifecycle.tick());
  }

  updateVoiceState(data: GatewayVoiceStateUpdateData) {
    return this.lifecycle.updateVoiceState(data);
  }

  listeners(guildId: string, channelId: string) {
    return this.events.listeners(guildId, channelId, this.lifecycle.botId());
  }

  dispatch(packet: AsksBotEvent, bot: APIUser) {
    return this.events.answer(packet, bot);
  }

  override async alarm() {
    try {
      prune(this.ctx.storage.sql);
    } catch (error) {
      log.error('Gateway pruning failed', { error });
    }
    try {
      await this.ensureConnected();
    } catch (error) {
      log.error('Gateway alarm failed', { error });
    }
  }

  private afterTick(status: LifecycleStatus) {
    const token = this.env.DISCORD_BOT_TOKEN;
    const ownsCommands = !this.env.ONLY_CHANNEL_ID;
    if (status.started && token && ownsCommands) this.ctx.waitUntil(this.syncCommands(token));
    return this.withCommands(status);
  }

  private withCommands(status: LifecycleStatus) {
    return {
      mode: this.env.GATEWAY_MODE,
      version: this.env.VERSION ?? null,
      ...status,
      commandsError: this.commandsError,
    };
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
}

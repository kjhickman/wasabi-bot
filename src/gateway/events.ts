import {
  GatewayDispatchEvents,
  type APIUser,
  type GatewayDispatchPayload,
  type GatewayInteractionCreateDispatch,
  type GatewayMessageCreateDispatch,
} from 'discord-api-types/v10';
import { Histories } from '../chat/history.ts';
import { addressesBot, replyToMessage } from '../chat/index.ts';
import { createRunner } from '../commands/runner.ts';
import { messageReader } from '../discord.ts';
import type { CommandEnv, Env } from '../env.ts';
import { log } from '../log.ts';
import type { OpenAIClient } from '../openai.ts';
import { claim } from '../storage.ts';
import { createUsage } from '../usage.ts';
import { handleInteraction } from './interactions.ts';
import { applyVoiceEvent, cachedVoiceChannel, countListeners } from './voice-states.ts';

export type AsksBotEvent = GatewayInteractionCreateDispatch | GatewayMessageCreateDispatch;

interface EventsOptions {
  sql: SqlStorage;
  env: Env;
  openai: OpenAIClient | undefined;
  redispatch(packet: AsksBotEvent, bot: APIUser): Promise<unknown>;
  clock?: () => number;
}

export interface Events {
  receive(packet: GatewayDispatchPayload, bot: APIUser): Promise<void>;
  answer(packet: AsksBotEvent, bot: APIUser): Promise<void>;
  listeners(guildId: string, channelId: string, botId: string | undefined): number | null;
  disconnected(): void;
}

export function createEvents({
  sql,
  env,
  openai,
  redispatch,
  clock = Date.now,
}: EventsOptions): Events {
  const token = env.DISCORD_BOT_TOKEN ?? '';
  const histories = new Histories(messageReader(token));
  const commandsEnv = commandEnv(env, sql);

  return {
    receive(packet, bot) {
      histories.apply(packet);
      const pending = [
        logIfFails('Voice event failed', packet, () =>
          applyVoiceEvent(packet, { sql, botId: bot.id, radio: env.RADIO }),
        ),
      ];
      if (asksBot(packet, bot) && inAnsweredChannel(packet, env.ONLY_CHANNEL_ID)) {
        pending.push(
          logIfFails('Answering an event failed', packet, () => redispatch(packet, bot)),
        );
      }
      return Promise.all(pending).then(() => undefined);
    },

    async answer(packet, bot) {
      if (!claim(sql, packet.d.id, clock())) return;
      const usage = createUsage(sql, openai, clock);
      const runner = createRunner(commandsEnv, usage);
      if (packet.t === GatewayDispatchEvents.InteractionCreate) {
        await handleInteraction(packet.d, { runner });
        return;
      }
      await replyToMessage(packet.d, { bot, token, usage, runner, histories });
    },

    listeners(guildId, channelId, botId) {
      return countListeners(sql, guildId, channelId, botId);
    },

    disconnected() {
      histories.disconnected();
    },
  };
}

function asksBot(packet: GatewayDispatchPayload, bot: APIUser): packet is AsksBotEvent {
  return (
    packet.t === GatewayDispatchEvents.InteractionCreate ||
    (packet.t === GatewayDispatchEvents.MessageCreate && addressesBot(packet.d, bot))
  );
}

function inAnsweredChannel(packet: AsksBotEvent, onlyChannelId: string | undefined) {
  if (!onlyChannelId) return true;
  const channelId =
    packet.t === GatewayDispatchEvents.InteractionCreate
      ? packet.d.channel?.id
      : packet.d.channel_id;
  return channelId === onlyChannelId;
}

async function logIfFails(
  message: string,
  packet: GatewayDispatchPayload,
  work: () => Promise<unknown>,
) {
  try {
    await work();
  } catch (error) {
    log.error(message, { event: packet.t, error });
  }
}

function commandEnv({ OPENAI_API_KEY: _key, ...env }: Env, sql: SqlStorage): CommandEnv {
  return {
    ...env,
    cachedVoiceChannel: (guildId, userId) => cachedVoiceChannel(sql, guildId, userId),
  };
}

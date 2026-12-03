import { GatewayDispatchEvents, type GatewayDispatchPayload } from 'discord-api-types/v10';
import { DISCORD_EPOCH_MS } from '../../src/discord.ts';

export function snowflake(createdAt = Date.now(), increment = 0) {
  return ((BigInt(createdAt - DISCORD_EPOCH_MS) << 22n) + BigInt(increment)).toString();
}

export function voiceStateUpdate(guildId: string, userId: string, channelId: string | null) {
  return {
    op: 0,
    s: 1,
    t: GatewayDispatchEvents.VoiceStateUpdate,
    d: { guild_id: guildId, user_id: userId, channel_id: channelId },
  } as unknown as GatewayDispatchPayload;
}

export const chooseArgs = {
  option1: 'WoW',
  option2: 'Overwatch',
  option3: null,
  option4: null,
  option5: null,
  option6: null,
  option7: null,
  count: null,
};

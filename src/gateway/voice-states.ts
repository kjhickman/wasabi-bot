import {
  GatewayDispatchEvents,
  type GatewayDispatchPayload,
  type GatewayVoiceState,
} from 'discord-api-types/v10';
import type { Radio } from '../radio/durable-object.ts';

type VoiceState = Pick<GatewayVoiceState, 'user_id' | 'channel_id'>;

interface VoiceEventOptions {
  sql: SqlStorage;
  botId: string;
  radio: DurableObjectNamespace<Radio>;
}

export function migrateVoiceStates(sql: SqlStorage) {
  sql.exec(
    'CREATE TABLE IF NOT EXISTS voice_states (guild_id TEXT NOT NULL, user_id TEXT NOT NULL, channel_id TEXT NOT NULL, PRIMARY KEY (guild_id, user_id))',
  );
  sql.exec('CREATE TABLE IF NOT EXISTS unknown_guilds (guild_id TEXT PRIMARY KEY)');
}

export async function applyVoiceEvent(
  packet: GatewayDispatchPayload,
  { sql, botId, radio }: VoiceEventOptions,
) {
  switch (packet.t) {
    case GatewayDispatchEvents.Ready:
      return startSessionWithUnknownGuilds(
        sql,
        packet.d.guilds.map((guild) => guild.id),
      );
    case GatewayDispatchEvents.GuildCreate:
      if (packet.d.unavailable) return markGuildUnknown(sql, packet.d.id);
      markGuildKnown(sql, packet.d.id);
      return replaceVoiceStates(
        sql,
        packet.d.id,
        'voice_states' in packet.d ? packet.d.voice_states : [],
      );
    case GatewayDispatchEvents.GuildDelete:
      if (packet.d.unavailable) return markGuildUnknown(sql, packet.d.id);
      markGuildKnown(sql, packet.d.id);
      return replaceVoiceStates(sql, packet.d.id, []);
    case GatewayDispatchEvents.VoiceStateUpdate: {
      const guildId = packet.d.guild_id;
      if (!guildId) return;
      saveVoiceState(sql, guildId, packet.d);
      if (packet.d.user_id === botId) await radio.getByName(guildId).voiceEvent(packet);
      return;
    }
    case GatewayDispatchEvents.VoiceServerUpdate:
      await radio.getByName(packet.d.guild_id).voiceEvent(packet);
  }
}

export function cachedVoiceChannel(sql: SqlStorage, guildId: string, userId: string) {
  return sql
    .exec<{ channel_id: string }>(
      'SELECT channel_id FROM voice_states WHERE guild_id = ? AND user_id = ?',
      guildId,
      userId,
    )
    .toArray()[0]?.channel_id;
}

export function countListeners(
  sql: SqlStorage,
  guildId: string,
  channelId: string,
  botId: string | undefined,
): number | null {
  if (botId === undefined || isGuildUnknown(sql, guildId)) return null;
  return sql
    .exec<{ count: number }>(
      'SELECT COUNT(*) AS count FROM voice_states WHERE guild_id = ? AND channel_id = ? AND user_id != ?',
      guildId,
      channelId,
      botId,
    )
    .one().count;
}

function isGuildUnknown(sql: SqlStorage, guildId: string) {
  return sql.exec('SELECT 1 FROM unknown_guilds WHERE guild_id = ?', guildId).toArray().length > 0;
}

function startSessionWithUnknownGuilds(sql: SqlStorage, guildIds: string[]) {
  sql.exec('DELETE FROM voice_states');
  sql.exec('DELETE FROM unknown_guilds');
  for (const guildId of guildIds) {
    sql.exec('INSERT OR IGNORE INTO unknown_guilds (guild_id) VALUES (?)', guildId);
  }
}

function markGuildUnknown(sql: SqlStorage, guildId: string) {
  sql.exec('INSERT OR IGNORE INTO unknown_guilds (guild_id) VALUES (?)', guildId);
  replaceVoiceStates(sql, guildId, []);
}

function markGuildKnown(sql: SqlStorage, guildId: string) {
  sql.exec('DELETE FROM unknown_guilds WHERE guild_id = ?', guildId);
}

function replaceVoiceStates(sql: SqlStorage, guildId: string, states: VoiceState[]) {
  sql.exec('DELETE FROM voice_states WHERE guild_id = ?', guildId);
  for (const state of states) saveVoiceState(sql, guildId, state);
}

function saveVoiceState(sql: SqlStorage, guildId: string, state: VoiceState) {
  if (state.channel_id) {
    sql.exec(
      'INSERT OR REPLACE INTO voice_states (guild_id, user_id, channel_id) VALUES (?, ?, ?)',
      guildId,
      state.user_id,
      state.channel_id,
    );
  } else {
    sql.exec('DELETE FROM voice_states WHERE guild_id = ? AND user_id = ?', guildId, state.user_id);
  }
}

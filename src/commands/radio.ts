import {
  ApplicationCommandOptionType,
  ApplicationCommandType,
  InteractionContextType,
  Routes,
  type APIApplicationCommandInteractionDataOption,
  type RESTGetAPIGuildVoiceStateUserResult,
} from 'discord-api-types/v10';
import { discordFetch, escapeMarkdown } from '../discord.ts';
import type { CommandEnv } from '../env.ts';
import { log } from '../log.ts';
import { findStation, stationChoices } from '../radio/stations.ts';
import { CommandError, type SlashCommand } from './command.ts';

export const radio = {
  definition: {
    name: 'radio',
    description: 'Play internet radio in your voice channel.',
    type: ApplicationCommandType.ChatInput,
    contexts: [InteractionContextType.Guild],
    options: [
      {
        type: ApplicationCommandOptionType.Subcommand,
        name: 'play',
        description: 'Play a station in your voice channel, or switch stations.',
        options: [
          {
            type: ApplicationCommandOptionType.String,
            name: 'station',
            description: 'A station name, genre, or stream URL',
            required: true,
            autocomplete: true,
          },
        ],
      },
      {
        type: ApplicationCommandOptionType.Subcommand,
        name: 'stop',
        description: 'Stop the radio and leave the voice channel.',
      },
    ],
  },
  autocomplete(data, { env, signal, guildId, userId }) {
    if (guildId && userId) {
      startRadioForListener(env, guildId, userId).catch((error: unknown) =>
        log.error('Radio unreachable for early start', { guildId, error }),
      );
    }
    const typed = subcommandOptions(data.options).find(
      (option) => 'focused' in option && option.focused,
    );
    return stationChoices(String(typed?.value ?? '').trim(), signal);
  },

  async execute(data, { env, signal, guildId, userId, acknowledge }) {
    const [subcommand] = data.options ?? [];
    if (!guildId || !userId || subcommand?.type !== ApplicationCommandOptionType.Subcommand) {
      throw new CommandError('Use /radio in a server.');
    }
    const guildRadio = env.RADIO.getByName(guildId);
    if (subcommand.name === 'stop') {
      const stopped = await guildRadio.stop();
      return { content: stopped ? 'Stopped the radio.' : "The radio isn't playing." };
    }

    const input = subcommandOptions(data.options).find((option) => option.name === 'station');
    const [channelId, station] = await Promise.all([
      voiceChannel(env, guildId, userId, signal),
      findStation(String(input?.value ?? '').trim(), signal),
    ]);
    const acknowledging = acknowledge?.();
    const wasPlaying = guildRadio.isPlaying();
    const starting = wasPlaying.then(() => guildRadio.play(guildId, channelId, station));
    const stopIfStarted = async () => {
      if (await wasPlaying) return;
      await guildRadio
        .stop()
        .catch((error: unknown) => log.error('Radio cleanup failed', { guildId, error }));
    };
    const [acknowledged, started] = await Promise.allSettled([
      acknowledging?.catch(async (error: unknown) => {
        await stopIfStarted();
        throw error;
      }),
      starting,
    ]);
    if (acknowledged.status === 'rejected') {
      await stopIfStarted();
      throw acknowledged.reason;
    }
    if (started.status === 'rejected') {
      await stopIfStarted();
      throw started.reason;
    }
    if (started.value) throw new CommandError(started.value);
    return { content: `Playing **${escapeMarkdown(station.name)}** in <#${channelId}>.` };
  },
} satisfies SlashCommand;

function subcommandOptions(options: APIApplicationCommandInteractionDataOption[] = []) {
  const [subcommand] = options;
  return subcommand?.type === ApplicationCommandOptionType.Subcommand
    ? (subcommand.options ?? [])
    : [];
}

async function startRadioForListener(env: CommandEnv, guildId: string, userId: string) {
  if (!env.cachedVoiceChannel(guildId, userId)) return;
  await env.RADIO.getByName(guildId).startEarly(guildId);
}

async function voiceChannel(env: CommandEnv, guildId: string, userId: string, signal: AbortSignal) {
  const local = env.cachedVoiceChannel(guildId, userId);
  if (local) return local;
  const response = await discordFetch(Routes.guildVoiceState(guildId, userId), {
    token: env.DISCORD_BOT_TOKEN ?? '',
    signal,
  });
  if (response.status === 404) throw new CommandError('Join a voice channel first.');
  if (!response.ok) throw new Error(`Voice state lookup failed: HTTP ${response.status}`);
  const { channel_id: channelId } = await response.json<RESTGetAPIGuildVoiceStateUserResult>();
  if (!channelId) throw new CommandError('Join a voice channel first.');
  return channelId;
}

import type { DiscordGateway } from './gateway/durable-object.ts';
import { cachedVoiceChannel } from './gateway/voice-states.ts';
import type { Radio, RadioPlayer } from './radio/player.ts';

export interface Env {
  DISCORD_GATEWAY: DurableObjectNamespace<DiscordGateway>;
  RADIO: DurableObjectNamespace<Radio>;
  RADIO_PLAYER: DurableObjectNamespace<RadioPlayer>;
  GATEWAY_MODE: 'dev' | 'staging' | 'prod';
  VERSION?: string;
  DISCORD_BOT_TOKEN?: string;
  GATEWAY_CONTROL_TOKEN?: string;
  OPENAI_API_KEY?: string;
}

export type CommandEnv = Omit<Env, 'OPENAI_API_KEY'> & {
  cachedVoiceChannel(guildId: string, userId: string): string | undefined;
};

export function commandEnv({ OPENAI_API_KEY: _key, ...env }: Env, sql: SqlStorage): CommandEnv {
  return {
    ...env,
    cachedVoiceChannel: (guildId, userId) => cachedVoiceChannel(sql, guildId, userId),
  };
}

declare global {
  namespace Cloudflare {
    interface GlobalProps {
      mainModule: typeof import('./index.ts');
    }
  }
}

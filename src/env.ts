import type { DiscordGateway } from './gateway/durable-object.ts';
import type { Radio } from './radio/durable-object.ts';

export interface Env {
  DISCORD_GATEWAY: DurableObjectNamespace<DiscordGateway>;
  RADIO: DurableObjectNamespace<Radio>;
  GATEWAY_MODE: 'dev' | 'staging' | 'prod';
  VERSION?: string;
  DISCORD_BOT_TOKEN?: string;
  GATEWAY_CONTROL_TOKEN?: string;
  OPENAI_API_KEY?: string;
  ONLY_CHANNEL_ID?: string;
}

export type CommandEnv = Omit<Env, 'OPENAI_API_KEY'> & {
  cachedVoiceChannel(guildId: string, userId: string): string | undefined;
};

declare global {
  namespace Cloudflare {
    interface GlobalProps {
      mainModule: typeof import('./index.ts');
    }
  }
}

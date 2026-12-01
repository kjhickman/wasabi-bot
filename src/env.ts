import type { DiscordGateway } from './gateway/durable-object.ts';
import type { RadioPlayer } from './radio/player.ts';

export interface Env {
  DISCORD_GATEWAY: DurableObjectNamespace<DiscordGateway>;
  RADIO_PLAYER: DurableObjectNamespace<RadioPlayer>;
  GATEWAY_MODE: 'dev' | 'staging' | 'prod';
  // The deploy sets this: a Release's tag in prod, the commit's short SHA in staging.
  VERSION?: string;
  DISCORD_BOT_TOKEN?: string;
  GATEWAY_CONTROL_TOKEN?: string;
  OPENAI_API_KEY?: string;
}

// Only the OpenAI module reads the model provider's key, so Commands get the rest.
export type CommandEnv = Omit<Env, 'OPENAI_API_KEY'>;

export function commandEnv({ OPENAI_API_KEY: _key, ...env }: Env): CommandEnv {
  return env;
}

declare global {
  namespace Cloudflare {
    interface GlobalProps {
      mainModule: typeof import('./index.ts');
    }
  }
}

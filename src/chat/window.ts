import type { APIMessage } from 'discord-api-types/v10';
import { compareSnowflakes } from '../gateway/channel-cache.ts';

const PROMPT_START = 50;
const PROMPT_LIMIT = 70;

export function promptWindow(
  cached: APIMessage[],
  trigger: APIMessage,
  anchorId: string | undefined,
) {
  const earlier = cached.filter((message) => compareSnowflakes(message.id, trigger.id) < 0);
  const anchored = earlier.findIndex((message) => message.id === anchorId);
  const fits = anchored !== -1 && earlier.length - anchored < PROMPT_LIMIT;
  const start = fits ? anchored : Math.max(0, earlier.length - (PROMPT_START - 1));
  return { history: earlier.slice(start), anchorId: earlier[start]?.id };
}

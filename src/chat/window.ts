import type { APIMessage } from 'discord-api-types/v10';
import { compareSnowflakes } from '../gateway/channel-cache.ts';

const WINDOW = 50;
const WINDOW_LIMIT = 70;

export function promptWindow(
  cached: APIMessage[],
  trigger: APIMessage,
  anchorId: string | undefined,
) {
  const earlier = cached.filter((message) => compareSnowflakes(message.id, trigger.id) < 0);
  const anchorIndex = earlier.findIndex((message) => message.id === anchorId);
  const anchorHolds = anchorIndex !== -1 && earlier.length - anchorIndex + 1 <= WINDOW_LIMIT;
  const start = anchorHolds ? anchorIndex : Math.max(0, earlier.length + 1 - WINDOW);
  return { history: earlier.slice(start), anchorId: earlier[start]?.id };
}

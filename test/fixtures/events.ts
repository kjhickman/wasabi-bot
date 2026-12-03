import { vi } from 'vite-plus/test';
import type { Env } from '../../src/env.ts';
import { createEvents, type Events } from '../../src/gateway/events.ts';
import { fakeOpenAI } from './openai.ts';
import { sqlStorage } from './sql.ts';

const NOW = Date.UTC(2026, 11, 1, 12);

export function inProcessEvents({
  sql = sqlStorage(),
  onlyChannelId,
}: { sql?: SqlStorage; onlyChannelId?: string } = {}) {
  const openai = fakeOpenAI();
  const radio = {
    play: vi.fn(async () => undefined),
    isPlaying: vi.fn(async () => false),
    stop: vi.fn(async () => false),
    voiceEvent: vi.fn(async () => undefined),
  };
  const env = {
    DISCORD_BOT_TOKEN: 'bot-token',
    RADIO: { getByName: () => radio },
    ONLY_CHANNEL_ID: onlyChannelId,
  } as unknown as Env;
  const events: Events = createEvents({
    sql,
    env,
    openai,
    redispatch: (packet, bot) => events.answer(packet, bot),
    clock: () => NOW,
  });
  return { events, sql, openai, radio };
}

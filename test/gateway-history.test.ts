import { afterEach, beforeAll, describe, expect, it, vi } from 'vite-plus/test';
import { snowflake } from './fixtures/builders.ts';
import {
  buildWorkers,
  connected,
  control,
  createRuntime,
  discordState,
  disposeRuntime,
  fake,
} from './fixtures/gateway-runtime.ts';

beforeAll(buildWorkers);
afterEach(disposeRuntime);

function message(
  id: string,
  s: number,
  content: string,
  {
    author = { id: '400', username: 'kyle' },
    mentions = [{ id: '100', username: 'wasabibot' }],
  } = {},
) {
  return {
    op: 0,
    t: 'MESSAGE_CREATE',
    s,
    d: { id, guild_id: '1', channel_id: '300', content, author, mentions },
  };
}

describe('Chat Reply history in workerd', () => {
  it('serves consecutive Chat Replies in a channel from memory, including live messages', async () => {
    createRuntime();
    await (await control('start')).text();
    await connected();
    await (await fake('emit', message('500', 2, '<@100> hi'))).text();
    await vi.waitFor(async () => expect((await discordState()).replies).toHaveLength(1));
    await (
      await fake(
        'emit',
        message(snowflake(Date.now() + 1_000), 3, 'live note', {
          author: { id: '500', username: 'sam' },
          mentions: [],
        }),
      )
    ).text();
    await (
      await fake('emit', message(snowflake(Date.now() + 2_000), 4, '<@100> and tacos?'))
    ).text();
    await vi.waitFor(async () => expect((await discordState()).replies).toHaveLength(2));

    const state = await discordState();
    expect(state.historyReads).toBe(1);
    expect(state.responseInputs[1]).toEqual([
      { role: 'user', content: 'kyle: @wasabibot hi' },
      { role: 'assistant', content: 'Hey!' },
      { role: 'user', content: 'sam: live note' },
      { role: 'user', content: 'kyle: @wasabibot and tacos?' },
    ]);
  }, 15_000);

  it('reads the channel again after a reconnect clears what the Gateway had cached', async () => {
    createRuntime();
    await (await control('start')).text();
    await connected();
    await (await fake('emit', message('500', 2, '<@100> hi'))).text();
    await vi.waitFor(async () => expect((await discordState()).replies).toHaveLength(1));
    await (await fake('disconnect', { code: 4000 })).text();
    await vi.waitFor(
      async () =>
        expect((await discordState()).packets.some((packet) => packet.op === 6)).toBe(true),
      { timeout: 8_000 },
    );
    await connected();
    await (await fake('emit', message(snowflake(Date.now() + 1_000), 3, '<@100> again'))).text();
    await vi.waitFor(async () => expect((await discordState()).replies).toHaveLength(2));

    expect((await discordState()).historyReads).toBe(2);
  }, 20_000);
});

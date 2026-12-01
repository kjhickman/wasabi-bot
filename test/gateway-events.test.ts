import { afterEach, beforeAll, describe, expect, it, vi } from 'vite-plus/test';
import { snowflakeTime } from '../src/discord.ts';
import { snowflake } from './fixtures/builders.ts';
import {
  buildWorkers,
  connected,
  control,
  createRuntime,
  discordState,
  disposeRuntime,
  fake,
  reconcile,
  runtime,
  status,
} from './fixtures/gateway-runtime.ts';

beforeAll(buildWorkers);
afterEach(disposeRuntime);

function conchInteraction(age = 0) {
  const id = snowflake(Date.now() - age);
  return {
    op: 0,
    t: 'INTERACTION_CREATE',
    s: 2,
    d: {
      type: 2,
      id,
      token: 'interaction-token',
      user: { id: '400' },
      data: {
        type: 1,
        name: 'conch',
        options: [{ type: 3, name: 'question', value: 'Is the sky blue?' }],
      },
    },
  };
}

function captionInteraction() {
  const id = snowflake();
  return {
    op: 0,
    t: 'INTERACTION_CREATE',
    s: 2,
    d: {
      type: 2,
      id,
      application_id: '900',
      token: 'interaction-token',
      user: { id: '400' },
      data: {
        type: 1,
        name: 'caption',
        options: [{ type: 11, name: 'image', value: '700' }],
        resolved: {
          attachments: {
            '700': {
              id: '700',
              filename: 'cat.png',
              content_type: 'image/png',
              size: 4,
              url: 'https://cdn.discordapp.com/ephemeral-attachments/1/700/cat.png',
            },
          },
        },
      },
    },
  };
}

function message(
  id: string,
  s: number,
  mentions = [{ id: '100', username: 'wasabibot' }],
  dm = false,
) {
  return {
    op: 0,
    t: 'MESSAGE_CREATE',
    s,
    d: {
      id,
      guild_id: dm ? undefined : '1',
      channel_id: '300',
      content: '<@100> hi',
      author: { id: '400', username: 'kyle' },
      mentions,
    },
  };
}

function voiceState(userId: string, channelId: string, s: number) {
  return {
    op: 0,
    t: 'VOICE_STATE_UPDATE',
    s,
    d: { guild_id: '1', user_id: userId, channel_id: channelId },
  };
}

function playRadio(station: string) {
  return {
    op: 0,
    t: 'INTERACTION_CREATE',
    s: 2,
    d: {
      type: 2,
      id: snowflake(),
      application_id: '900',
      token: 'interaction-token',
      guild_id: '1',
      member: { user: { id: '400', username: 'kyle' } },
      data: {
        type: 1,
        name: 'radio',
        options: [
          { type: 1, name: 'play', options: [{ type: 3, name: 'station', value: station }] },
        ],
      },
    },
  };
}

describe('Gateway in workerd', () => {
  it('handles /conch directly and suppresses duplicate interaction side effects', async () => {
    createRuntime();
    await (await control('start')).text();
    await connected();
    const interaction = conchInteraction();
    await (await fake('emit', interaction)).text();
    await vi.waitFor(async () => expect((await discordState()).callbacks).toHaveLength(1));
    await (await fake('emit', { ...interaction, s: 3 })).text();
    await vi.waitFor(async () => expect((await status()).lastEvent).toBe('INTERACTION_CREATE'));
    await (await runtime!.dispatchFetch('https://bot.test/_test/crash')).text();
    await reconcile();
    await connected();
    await (await fake('emit', { ...interaction, s: 4 })).text();
    await vi.waitFor(async () => expect((await status()).lastEvent).toBe('INTERACTION_CREATE'));

    const state = await discordState();
    expect(state.decisions).toBe(1);
    expect(state.callbacks).toEqual([
      { type: 4, data: { content: 'Yes', allowed_mentions: { parse: [] } } },
    ]);
  }, 15_000);

  it('answers the Mock message command', async () => {
    createRuntime();
    await (await control('start')).text();
    await connected();
    await (
      await fake('emit', {
        op: 0,
        t: 'INTERACTION_CREATE',
        s: 2,
        d: {
          type: 2,
          id: snowflake(),
          token: 'interaction-token',
          user: { id: '400' },
          data: {
            type: 3,
            name: 'Mock',
            target_id: '800',
            resolved: { messages: { '800': { content: 'nice job' } } },
          },
        },
      })
    ).text();
    await vi.waitFor(async () => expect((await discordState()).callbacks).toHaveLength(1));

    expect((await discordState()).callbacks).toEqual([
      { type: 4, data: { content: 'NiCe JoB', allowed_mentions: { parse: [] } } },
    ]);
  }, 15_000);

  it('defers /caption within the response window and edits in the image with a caption that takes longer', async () => {
    createRuntime();
    await (await fake('configure', { responseDelay: 3_500 })).text();
    await (await control('start')).text();
    await connected();
    const interaction = captionInteraction();
    const deadline = snowflakeTime(interaction.d.id) + 3_000;
    await (await fake('emit', interaction)).text();
    await vi.waitFor(async () => expect((await discordState()).edits).toHaveLength(1), {
      timeout: 8_000,
    });

    const state = await discordState();
    expect(state.callbacks).toEqual([{ type: 5 }]);
    expect(state.callbackTimes[0]).toBeLessThan(deadline);
    expect(state.edits).toEqual([
      {
        method: 'PATCH',
        path: '/api/v10/webhooks/900/interaction-token/messages/%40original',
        body: {
          content: 'Hey!',
          allowed_mentions: { parse: [] },
          attachments: [{ id: 0, filename: 'cat.png' }],
        },
        files: [
          { name: 'files[0]', filename: 'cat.png', type: 'image/png', bytes: [137, 80, 78, 71] },
        ],
        at: expect.any(Number),
      },
    ]);
    expect(state.edits[0]!.at).toBeGreaterThan(deadline);
  }, 15_000);

  it('replies once to each mention or DM and ignores other messages and replayed duplicates', async () => {
    createRuntime();
    await (await control('start')).text();
    await connected();
    await (await fake('emit', message('499', 2, []))).text();
    await (await fake('emit', message('500', 3))).text();
    await (await fake('emit', message('500', 4))).text();
    await (await fake('emit', message('501', 5))).text();
    await (await fake('emit', message('502', 6, [], true))).text();
    await vi.waitFor(async () => expect((await discordState()).replies).toHaveLength(3));

    const state = await discordState();
    expect(state.replies.map((reply) => reply.content)).toEqual(['Hey!', 'Hey!', 'Hey!']);
    expect(state.replies.map((reply) => reply.message_reference?.message_id).sort()).toEqual([
      '500',
      '501',
      undefined,
    ]);
  }, 15_000);

  it('shortens generation for delayed interactions to leave time for the direct callback', async () => {
    createRuntime();
    await (await fake('configure', { decisionDelay: 2_000 })).text();
    await (await control('start')).text();
    await connected();
    const interaction = conchInteraction(1_000);
    const deadline = snowflakeTime(interaction.d.id) + 3_000;
    await (await fake('emit', interaction)).text();
    await vi.waitFor(async () => expect((await discordState()).callbacks).toHaveLength(1), {
      timeout: 4_000,
    });

    const state = await discordState();
    expect(state.decisions).toBe(1);
    expect(state.callbackTimes[0]).toBeLessThan(deadline);
    expect(state.callbacks[0]!.data.content).toBe("The conch couldn't answer. Try again.");
    expect(state.callbacks[0]!.type).toBe(4);
  }, 10_000);

  it('plays in the voice channel the Gateway has heard the caller join, without asking Discord', async () => {
    createRuntime();
    await (await control('start')).text();
    await connected();
    await (await fake('emit', voiceState('400', '500', 2))).text();
    await vi.waitFor(async () => expect((await status()).lastEvent).toBe('VOICE_STATE_UPDATE'));
    await (await fake('emit', playRadio('https://ice.example.com/jazz.mp3'))).text();
    await vi.waitFor(async () => expect((await discordState()).edits).toHaveLength(1));

    const state = await discordState();
    expect(state.voiceStateLookups).toEqual([]);
    expect(state.edits).toEqual([
      expect.objectContaining({
        body: expect.objectContaining({ content: 'Playing **ice.example.com** in <#500>.' }),
      }),
    ]);
  }, 15_000);

  it("asks Discord for the caller's voice channel when the Gateway has no voice state for them", async () => {
    createRuntime();
    await (await fake('configure', { voiceChannel: '600' })).text();
    await (await control('start')).text();
    await connected();
    await (await fake('emit', playRadio('https://ice.example.com/jazz.mp3'))).text();
    await vi.waitFor(async () => expect((await discordState()).edits).toHaveLength(1));

    const state = await discordState();
    expect(state.voiceStateLookups).toEqual(['/api/v10/guilds/1/voice-states/400']);
    expect(state.edits).toEqual([
      expect.objectContaining({
        body: expect.objectContaining({ content: 'Playing **ice.example.com** in <#600>.' }),
      }),
    ]);
  }, 15_000);
});

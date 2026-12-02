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

describe('Gateway in workerd', () => {
  it("answers /conch end to end, through the Gateway's own stub", async () => {
    createRuntime();
    await (await control('start')).text();
    await connected();
    await (await fake('emit', conchInteraction())).text();
    await vi.waitFor(async () => expect((await discordState()).callbacks).toHaveLength(1));

    const state = await discordState();
    expect(state.decisions).toBe(1);
    expect(state.callbacks).toEqual([
      { type: 4, data: { content: '> Is the sky blue?\nYes', allowed_mentions: { parse: [] } } },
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
});

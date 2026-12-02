import type { GatewayDispatchPayload } from 'discord-api-types/v10';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { Env } from '../src/env.ts';
import {
  applyVoiceEvent,
  cachedVoiceChannel,
  countListeners,
} from '../src/gateway/voice-states.ts';
import { migrate } from '../src/storage.ts';
import { voiceStateUpdate } from './fixtures/builders.ts';
import { sqlStorage } from './fixtures/sql.ts';

const BOT_ID = '100';
const voiceEvent = vi.fn();
const getByName = vi.fn(() => ({ voiceEvent }));
const radio = { getByName } as unknown as Env['RADIO'];
let sql: SqlStorage;

function apply(packet: GatewayDispatchPayload) {
  return applyVoiceEvent(packet, { sql, botId: BOT_ID, radio });
}

function deliver(t: string, d: object) {
  return apply({ op: 0, s: 1, t, d } as GatewayDispatchPayload);
}

function listeners(channelId = '400') {
  return countListeners(sql, '300', channelId, BOT_ID);
}

function guild(...states: [userId: string, channelId: string][]) {
  return deliver('GUILD_CREATE', {
    id: '300',
    voice_states: states.map(([user_id, channel_id]) => ({ user_id, channel_id })),
  });
}

function voice(userId: string, channelId: string | null) {
  return apply(voiceStateUpdate('300', userId, channelId));
}

beforeEach(() => {
  sql = sqlStorage();
  voiceEvent.mockReset();
  getByName.mockClear();
});

describe('voice states', () => {
  it('counts the people in each channel from GUILD_CREATE, leaving out the bot', async () => {
    await guild(['100', '400'], ['201', '400'], ['202', '400'], ['203', '401']);

    expect(listeners()).toBe(2);
    expect(listeners('401')).toBe(1);
  });

  it('follows people as they join, move, and leave', async () => {
    await guild(['201', '400']);

    await voice('202', '400');
    expect(listeners()).toBe(2);

    await voice('201', '401');
    await voice('202', null);
    expect(listeners()).toBe(0);
    expect(listeners('401')).toBe(1);
    expect(cachedVoiceChannel(sql, '300', '201')).toBe('401');
    expect(cachedVoiceChannel(sql, '300', '202')).toBeUndefined();
  });

  it.each([
    ['the bot leaves the guild', () => deliver('GUILD_DELETE', { id: '300' })],
    [
      'the guild becomes unavailable',
      () => deliver('GUILD_CREATE', { id: '300', unavailable: true }),
    ],
    ['the guild goes down', () => deliver('GUILD_DELETE', { id: '300', unavailable: true })],
    [
      'a new session starts',
      () => deliver('READY', { guilds: [{ id: '300', unavailable: true }] }),
    ],
  ])('forgets where people are when %s', async (_, event) => {
    await guild(['201', '400']);

    await event();

    expect(cachedVoiceChannel(sql, '300', '201')).toBeUndefined();
  });

  it('does not know who listens in a guild whose GUILD_CREATE has not arrived since READY', async () => {
    await guild(['201', '400']);

    await deliver('READY', { guilds: [{ id: '300', unavailable: true }] });

    expect(listeners()).toBeNull();
  });

  it('counts again from the GUILD_CREATE that follows READY', async () => {
    await deliver('READY', { guilds: [{ id: '300', unavailable: true }] });

    await guild(['201', '400'], ['202', '400']);

    expect(listeners()).toBe(2);
  });

  it('knows the guilds READY did not list', async () => {
    await guild(['201', '400']);

    await deliver('READY', { guilds: [{ id: '301', unavailable: true }] });

    expect(listeners()).toBe(0);
  });

  it.each([
    ['GUILD_CREATE', { id: '300', unavailable: true }],
    ['GUILD_DELETE', { id: '300', unavailable: true }],
  ])('does not know who listens while %s says the guild is unavailable', async (t, d) => {
    await guild(['201', '400']);

    await deliver(t, d);

    expect(listeners()).toBeNull();
  });

  it('knows nobody listens in a guild the bot has left', async () => {
    await deliver('READY', { guilds: [{ id: '300', unavailable: true }] });

    await deliver('GUILD_DELETE', { id: '300' });

    expect(listeners()).toBe(0);
  });

  it('does not know who listens without a session', async () => {
    await guild(['100', '400'], ['201', '400']);

    expect(countListeners(sql, '300', '400', undefined)).toBeNull();
  });

  it('still counts voice states stored before it tracked which guilds it knows', async () => {
    sql.exec('DROP TABLE unknown_guilds');
    sql.exec(
      "INSERT INTO voice_states (guild_id, user_id, channel_id) VALUES ('300', '201', '400')",
    );
    migrate(sql);

    expect(listeners()).toBe(1);
  });
});

describe('radio voice events', () => {
  it("forwards the bot's voice state and voice server to the guild's radio", async () => {
    await deliver('VOICE_STATE_UPDATE', {
      guild_id: '300',
      user_id: BOT_ID,
      channel_id: '400',
      session_id: 'voice-session',
    });
    await deliver('VOICE_SERVER_UPDATE', {
      guild_id: '300',
      token: 'voice-token',
      endpoint: 'voice.discord.media',
    });

    expect(getByName.mock.calls).toEqual([['300'], ['300']]);
    expect(voiceEvent.mock.calls.map(([packet]) => packet.t)).toEqual([
      'VOICE_STATE_UPDATE',
      'VOICE_SERVER_UPDATE',
    ]);
  });

  it("keeps other people's voice states to itself", async () => {
    await voice('201', '400');

    expect(voiceEvent).not.toHaveBeenCalled();
  });
});

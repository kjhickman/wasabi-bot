import {
  ApplicationCommandOptionType,
  ApplicationCommandType,
  InteractionResponseType,
  InteractionType,
  MessageFlags,
  type APIChatInputApplicationCommandInteractionData,
  type APIInteraction,
} from 'discord-api-types/v10';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { CommandError } from '../src/commands/command.ts';
import { radio } from '../src/commands/radio.ts';
import { createRunner } from '../src/commands/runner.ts';
import type { CommandEnv } from '../src/env.ts';
import { handleInteraction } from '../src/gateway/interactions.ts';
import { findStation, searchStations, stationChoices } from '../src/radio/stations.ts';
import { createUsage } from '../src/usage.ts';
import { snowflake } from './fixtures/builders.ts';
import { sqlStorage } from './fixtures/sql.ts';

const JAZZ_STREAM = 'http://jking.cdnstream1.com/b22139_128mp3';
const JAZZ = {
  stationuuid: 'd28420a4-eccf-47a2-ace1-088c7e7cb7e0',
  name: '  101 SMOOTH JAZZ ',
  codec: 'MP3',
  bitrate: 192,
  countrycode: 'US',
  url: JAZZ_STREAM,
  url_resolved: JAZZ_STREAM,
};
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const PLAYING = 'Playing **101 SMOOTH JAZZ** in <#400>.';
const signal = new AbortController().signal;
const defer = vi.fn(async () => {});
const caller = { guildId: '300', userId: '200', acknowledge: defer };
const fetchMock = vi.fn<typeof fetch>();
const play = vi.fn();
const stop = vi.fn();
const isPlaying = vi.fn<() => Promise<boolean>>();
const startEarly = vi.fn<(guildId: string) => Promise<void>>();
const gatewayVoiceChannels = new Map<string, string>();
const env = {
  DISCORD_BOT_TOKEN: 'bot-token',
  RADIO: {
    getByName: (name: string) =>
      name === '300' ? { play, stop, isPlaying, startEarly } : undefined,
  },
  cachedVoiceChannel: (guildId: string, userId: string) =>
    gatewayVoiceChannels.get(`${guildId}/${userId}`),
} as unknown as CommandEnv;
let stations: object[];
let tagged: object[];
let voiceChannel: string | null;
let sql: SqlStorage;
let nextId = 0;

function requested(path: string) {
  return fetchMock.mock.calls
    .map(([url]) => new URL(String(url)))
    .filter((url) => url.pathname === path);
}

function answerUrlLookup(answer: () => Promise<Response>) {
  const otherwise = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation((input, init) =>
    new URL(String(input)).pathname.startsWith('/json/url/') ? answer() : otherwise(input, init),
  );
}

function neverAnswered() {
  return new Promise<Response>(() => {});
}

function command(subcommand: string, options: object[] = []) {
  return {
    id: '1',
    type: ApplicationCommandType.ChatInput,
    name: 'radio',
    options: [{ type: ApplicationCommandOptionType.Subcommand, name: subcommand, options }],
  } as APIChatInputApplicationCommandInteractionData;
}

function playCommand(station: string) {
  return command('play', [
    { type: ApplicationCommandOptionType.String, name: 'station', value: station },
  ]);
}

function interaction(type: InteractionType, data: object) {
  return {
    type,
    id: snowflake(Date.now(), nextId++),
    application_id: '900',
    token: 'interaction-token',
    guild_id: '300',
    member: { user: { id: '200' } },
    data,
  } as unknown as APIInteraction;
}

function handle(command: APIInteraction) {
  return handleInteraction(command, { runner: createRunner(env, createUsage(sql, undefined)) });
}

function joinVoice(guildId: string, userId: string, channelId: string) {
  gatewayVoiceChannels.set(`${guildId}/${userId}`, channelId);
}

function callbacks() {
  return fetchMock.mock.calls
    .filter(([url]) => String(url).endsWith('/callback'))
    .map(([, init]) => JSON.parse(init!.body as string));
}

function edits() {
  return fetchMock.mock.calls
    .filter(([url]) => String(url).endsWith('/messages/%40original'))
    .map(([, init]) => JSON.parse(init!.body as string));
}

let clock = Date.UTC(2026, 11, 1);

beforeEach(() => {
  clock += HOUR;
  vi.useFakeTimers({ toFake: ['Date'], now: clock });
  sql = sqlStorage();
  gatewayVoiceChannels.clear();
  stations = [JAZZ];
  tagged = [];
  voiceChannel = '400';
  defer.mockClear();
  play.mockReset().mockResolvedValue(undefined);
  stop.mockReset().mockResolvedValue(false);
  isPlaying.mockReset().mockResolvedValue(false);
  startEarly.mockReset().mockResolvedValue(undefined);
  fetchMock.mockReset().mockImplementation(async (input) => {
    const url = new URL(String(input));
    if (url.pathname === '/json/stations/search') {
      return Response.json(url.searchParams.has('tag') ? tagged : stations);
    }
    if (url.pathname === `/json/url/${JAZZ.stationuuid}`) {
      return Response.json({ ok: true, name: JAZZ.name, url: JAZZ_STREAM });
    }
    if (url.pathname === '/api/v10/guilds/300/voice-states/200') {
      return voiceChannel
        ? Response.json({ channel_id: voiceChannel })
        : new Response(null, { status: 404 });
    }
    if (url.pathname.endsWith('/callback')) return new Response(null, { status: 204 });
    if (url.pathname.endsWith('/messages/%40original')) return Response.json({ id: 'original' });
    return new Response('Not found', { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('findStation', () => {
  it('plays a station found by name, and still counts the play with the directory', async () => {
    expect(await findStation('jazz', signal)).toEqual({
      name: '101 SMOOTH JAZZ',
      url: JAZZ_STREAM,
    });

    const options = { limit: '1', hidebroken: 'true', order: 'clickcount', reverse: 'true' };
    expect(
      requested('/json/stations/search').map((url) => Object.fromEntries(url.searchParams)),
    ).toEqual([
      { name: 'jazz', ...options },
      { tag: 'jazz', ...options },
    ]);
    expect(requested(`/json/url/${JAZZ.stationuuid}`)).toHaveLength(1);
  });

  it('plays the most played station for a genre', async () => {
    stations = [{ ...JAZZ, stationuuid: 'named-jazz', clickcount: 10 }];
    tagged = [{ ...JAZZ, clickcount: 90 }];

    expect(await findStation('jazz', signal)).toEqual({
      name: '101 SMOOTH JAZZ',
      url: JAZZ_STREAM,
    });
    expect(requested(`/json/url/${JAZZ.stationuuid}`)).toHaveLength(1);
  });

  it("takes the stream from the search result, not from the directory's lookup", async () => {
    answerUrlLookup(async () =>
      Response.json({ ok: true, name: 'Elsewhere', url: 'http://elsewhere.example/stream' }),
    );

    expect(await findStation('jazz', signal)).toEqual({
      name: '101 SMOOTH JAZZ',
      url: JAZZ_STREAM,
    });
  });

  it('does not wait on the play-count ping to play a station found by name', async () => {
    answerUrlLookup(neverAnswered);

    expect(await findStation('jazz', signal)).toEqual({
      name: '101 SMOOTH JAZZ',
      url: JAZZ_STREAM,
    });
    expect(requested(`/json/url/${JAZZ.stationuuid}`)).toHaveLength(1);
  });

  it.each([
    ['an error', async () => new Response('Down', { status: 500 })],
    ['no answer at all', () => Promise.reject(new TypeError('fetch failed'))],
  ])('still plays a station found by name when the play-count ping gets %s', async (_, answer) => {
    answerUrlLookup(answer);

    expect(await findStation('jazz', signal)).toEqual({
      name: '101 SMOOTH JAZZ',
      url: JAZZ_STREAM,
    });
  });

  it('uses the listed stream when the directory has not resolved one', async () => {
    stations = [{ ...JAZZ, url_resolved: '', url: 'http://listed.example/jazz' }];

    expect(await findStation('jazz', signal)).toEqual({
      name: '101 SMOOTH JAZZ',
      url: 'http://listed.example/jazz',
    });
  });

  it('explains when the directory lists no stream for the station it found', async () => {
    stations = [{ ...JAZZ, url_resolved: '', url: '' }];

    await expect(findStation('jazz', signal)).rejects.toEqual(
      new CommandError(`I couldn't find a station called "jazz".`),
    );
  });

  it('resolves a station picked from suggestions without a directory lookup', async () => {
    await stationChoices('jazz', signal);
    fetchMock.mockClear();
    answerUrlLookup(neverAnswered);

    expect(await findStation(JAZZ.stationuuid, signal)).toEqual({
      name: '101 SMOOTH JAZZ',
      url: JAZZ_STREAM,
    });
    expect(requested('/json/stations/search')).toEqual([]);
    expect(requested(`/json/url/${JAZZ.stationuuid}`)).toHaveLength(1);
  });

  it('asks the directory for a station it last saw five minutes ago', async () => {
    await stationChoices('jazz', signal);
    vi.advanceTimersByTime(5 * MINUTE);
    answerUrlLookup(async () =>
      Response.json({ ok: true, name: 'Moved Jazz', url: 'http://moved.example/jazz' }),
    );

    expect(await findStation(JAZZ.stationuuid, signal)).toEqual({
      name: 'Moved Jazz',
      url: 'http://moved.example/jazz',
    });
  });

  it('looks up a raw station ID it has not seen in the directory', async () => {
    answerUrlLookup(async () =>
      Response.json({ ok: true, name: 'Directory Name', url: 'http://directory.example/jazz' }),
    );

    expect(await findStation(JAZZ.stationuuid, signal)).toEqual({
      name: 'Directory Name',
      url: 'http://directory.example/jazz',
    });
    expect(requested('/json/stations/search')).toEqual([]);
  });

  it('plays a pasted stream URL as is', async () => {
    expect(await findStation('https://ice.example.com:8443/jazz.mp3', signal)).toEqual({
      name: 'ice.example.com:8443',
      url: 'https://ice.example.com:8443/jazz.mp3',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    [
      'a name with no station',
      'nothing like this',
      `I couldn't find a station called "nothing like this".`,
    ],
    [
      'an unknown station ID',
      '00000000-0000-0000-0000-000000000000',
      `I couldn't find a station called "00000000-0000-0000-0000-000000000000".`,
    ],
    ['a broken URL', 'http://', "That isn't a valid stream URL."],
  ])('explains %s', async (_, input, message) => {
    stations = [];

    await expect(findStation(input, signal)).rejects.toEqual(new CommandError(message));
  });

  it('explains when the directory is down or too slow', async () => {
    fetchMock.mockImplementationOnce(async () => new Response('Down', { status: 502 }));

    await expect(findStation('jazz', signal)).rejects.toEqual(
      new CommandError("I couldn't reach the station directory. Try again in a moment."),
    );
    expect(console.error).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Station lookup failed',
        error: expect.objectContaining({ message: 'Radio Browser returned HTTP 502' }),
        input: 'jazz',
      }),
    );
  });
});

describe('stationChoices', () => {
  it('labels each station with its country and quality, and fills in its ID', async () => {
    expect(await stationChoices('jazz', signal)).toEqual([
      { name: '101 SMOOTH JAZZ · US · MP3 · 192 kbps', value: JAZZ.stationuuid },
    ]);
    expect(requested('/json/stations/search')[0]!.searchParams.get('limit')).toBe('25');
  });

  it('shortens long names to fit Discord, keeping the details', async () => {
    stations = [{ ...JAZZ, name: 'Jazz '.repeat(30), bitrate: 0, codec: '' }];

    const [choice] = await stationChoices('jazz', signal);

    expect(choice!.name).toHaveLength(100);
    expect(choice!.name).toMatch(/^Jazz Jazz .*… · US$/);
  });

  it('reuses the suggestions for a query for five minutes', async () => {
    await stationChoices('jazz', signal);
    await stationChoices('jazz', signal);

    expect(requested('/json/stations/search')).toHaveLength(1);
  });

  it('searches again once the suggestions are five minutes old', async () => {
    await stationChoices('jazz', signal);
    vi.advanceTimersByTime(5 * MINUTE - 1_000);
    await stationChoices('jazz', signal);
    expect(requested('/json/stations/search')).toHaveLength(1);

    vi.advanceTimersByTime(1_000);
    await stationChoices('jazz', signal);

    expect(requested('/json/stations/search')).toHaveLength(2);
  });

  it('shares suggestions between queries that differ only in case or spacing', async () => {
    await stationChoices('Smooth  Jazz', signal);
    await stationChoices(' smooth jazz ', signal);

    expect(requested('/json/stations/search')).toHaveLength(1);
  });

  it('forgets the oldest query once it holds 200', async () => {
    for (let i = 0; i <= 200; i++) await stationChoices(`query ${i}`, signal);
    expect(requested('/json/stations/search')).toHaveLength(201);

    await stationChoices('query 200', signal);
    expect(requested('/json/stations/search')).toHaveLength(201);

    await stationChoices('query 0', signal);
    expect(requested('/json/stations/search')).toHaveLength(202);
  });

  it('asks again after a search fails rather than remembering the failure', async () => {
    fetchMock.mockImplementationOnce(async () => new Response('Down', { status: 502 }));

    await expect(stationChoices('jazz', signal)).rejects.toThrow('Radio Browser returned HTTP 502');
    expect(await stationChoices('jazz', signal)).toEqual([
      { name: '101 SMOOTH JAZZ · US · MP3 · 192 kbps', value: JAZZ.stationuuid },
    ]);
    expect(requested('/json/stations/search')).toHaveLength(2);
  });
});

describe('searchStations', () => {
  function station(id: number, clickcount: number, extra: object = {}) {
    return {
      stationuuid: `station-${id}`,
      name: ` Station ${id} `,
      codec: 'MP3',
      bitrate: 128,
      countrycode: 'US',
      tags: 'classic rock,rock,70s,80s,90s,oldies,hits',
      votes: 1_000 + id,
      clickcount,
      ...extra,
    };
  }

  it('finds stations by name and by genre, most played first, without repeats', async () => {
    stations = [station(1, 50), station(2, 10)];
    tagged = [station(3, 90, { codec: 'AAC', bitrate: 0, tags: '' }), station(1, 50)];

    expect(await searchStations('classic rock', signal)).toEqual([
      { id: 'station-3', name: 'Station 3', country: 'US', quality: 'AAC', tags: [], votes: 1_003 },
      {
        id: 'station-1',
        name: 'Station 1',
        country: 'US',
        quality: 'MP3 128 kbps',
        tags: ['classic rock', 'rock', '70s', '80s', '90s', 'oldies'],
        votes: 1_001,
      },
      expect.objectContaining({ id: 'station-2' }),
    ]);
    expect(
      requested('/json/stations/search').map((url) => [
        url.searchParams.get('name'),
        url.searchParams.get('tag'),
      ]),
    ).toEqual([
      ['classic rock', null],
      [null, 'classic rock'],
    ]);
  });

  it('lets a station from a station search be played by its ID without a directory lookup', async () => {
    const genreStation = '5b7f8c2e-0d4a-4c1b-9e3f-2a6d8e1f0b93';
    stations = [];
    tagged = [
      station(3, 90, { stationuuid: genreStation, url_resolved: 'http://genre.example/rock' }),
    ];
    await searchStations('classic rock', signal);
    fetchMock.mockClear();
    answerUrlLookup(neverAnswered);

    expect(await findStation(genreStation, signal)).toEqual({
      name: 'Station 3',
      url: 'http://genre.example/rock',
    });
    expect(requested('/json/stations/search')).toEqual([]);
  });

  it('keeps the eight most played', async () => {
    stations = Array.from({ length: 8 }, (_, i) => station(i, i));
    tagged = Array.from({ length: 8 }, (_, i) => station(i + 8, i + 8));

    const results = await searchStations('rock', signal);

    expect(results.map((result) => result.id)).toEqual(
      [15, 14, 13, 12, 11, 10, 9, 8].map((id) => `station-${id}`),
    );
  });
});

describe('/radio', () => {
  it("plays the station in the caller's voice channel", async () => {
    const response = await radio.execute(playCommand('jazz'), { ...caller, env, signal });

    expect(play).toHaveBeenCalledExactlyOnceWith('300', '400', {
      name: '101 SMOOTH JAZZ',
      url: JAZZ_STREAM,
    });
    expect(defer).toHaveBeenCalledOnce();
    expect(defer.mock.invocationCallOrder[0]).toBeLessThan(play.mock.invocationCallOrder[0]!);
    expect(response).toEqual({ content: PLAYING });
  });

  it('looks up the voice channel and the station at the same time', async () => {
    const otherwise = fetchMock.getMockImplementation()!;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    fetchMock.mockImplementation(async (input, init) => {
      if (new URL(String(input)).pathname === '/api/v10/guilds/300/voice-states/200') await held;
      return otherwise(input, init);
    });

    const playing = radio.execute(playCommand('jazz'), { ...caller, env, signal });
    await vi.waitFor(() => expect(requested('/json/stations/search')).toHaveLength(2));
    release();

    expect((await playing).content).toBe(PLAYING);
  });

  it('plays the channel the Gateway already has the caller in, without asking Discord', async () => {
    joinVoice('300', '200', '401');

    const response = await radio.execute(playCommand('jazz'), { ...caller, env, signal });

    expect(requested('/api/v10/guilds/300/voice-states/200')).toEqual([]);
    expect(play).toHaveBeenCalledExactlyOnceWith('300', '401', {
      name: '101 SMOOTH JAZZ',
      url: JAZZ_STREAM,
    });
    expect(response).toEqual({ content: 'Playing **101 SMOOTH JAZZ** in <#401>.' });
  });

  it('asks Discord when the Gateway has no voice state for the caller in this server', async () => {
    joinVoice('300', '201', '401');
    joinVoice('301', '200', '402');

    await radio.execute(playCommand('jazz'), { ...caller, env, signal });

    expect(requested('/api/v10/guilds/300/voice-states/200')).toHaveLength(1);
    expect(play).toHaveBeenCalledExactlyOnceWith('300', '400', {
      name: '101 SMOOTH JAZZ',
      url: JAZZ_STREAM,
    });
  });

  it('escapes markdown in station names', async () => {
    stations = [{ ...JAZZ, name: '*Smooth* Jazz_FM #1 > [live]' }];

    const response = await radio.execute(playCommand('jazz'), { ...caller, env, signal });

    expect(response.content).toBe(
      'Playing **\\*Smooth\\* Jazz\\_FM \\#1 \\> \\[live]** in <#400>.',
    );
  });

  it('asks the caller to join a voice channel first', async () => {
    voiceChannel = null;

    await expect(radio.execute(playCommand('jazz'), { ...caller, env, signal })).rejects.toEqual(
      new CommandError('Join a voice channel first.'),
    );
    expect(defer).not.toHaveBeenCalled();
    expect(play).not.toHaveBeenCalled();
  });

  it("passes on why the radio couldn't play", async () => {
    play.mockResolvedValue("That station isn't streaming right now.");

    await expect(radio.execute(playCommand('jazz'), { ...caller, env, signal })).rejects.toEqual(
      new CommandError("That station isn't streaming right now."),
    );
  });

  it('stops the radio it started when starting it throws', async () => {
    play.mockRejectedValue(new Error('Gateway unavailable'));

    await expect(radio.execute(playCommand('jazz'), { ...caller, env, signal })).rejects.toThrow(
      'Gateway unavailable',
    );
    expect(stop).toHaveBeenCalledOnce();
  });

  it.each([
    [true, 'Stopped the radio.'],
    [false, "The radio isn't playing."],
  ])('stops the radio (playing: %s)', async (playing, content) => {
    stop.mockResolvedValue(playing);

    const response = await radio.execute(command('stop'), { ...caller, env, signal });

    expect(defer).not.toHaveBeenCalled();
    expect(stop).toHaveBeenCalledOnce();
    expect(response.content).toBe(content);
  });

  it('only works in a server', async () => {
    await expect(radio.execute(command('stop'), { env, signal, userId: '200' })).rejects.toEqual(
      new CommandError('Use /radio in a server.'),
    );
  });
});

describe('/radio in Discord', () => {
  function run(station: string) {
    return handle(interaction(InteractionType.ApplicationCommand, playCommand(station)));
  }

  it('replies privately, without "thinking", when the caller is not in a voice channel', async () => {
    voiceChannel = null;

    await run('jazz');

    expect(callbacks()).toEqual([
      {
        type: InteractionResponseType.ChannelMessageWithSource,
        data: { content: 'Join a voice channel first.', flags: MessageFlags.Ephemeral },
      },
    ]);
    expect(edits()).toEqual([]);
    expect(play).not.toHaveBeenCalled();
  });

  it.each([
    [
      'an unknown station',
      'nothing like this',
      `I couldn't find a station called "nothing like this".`,
    ],
    ['a broken stream URL', 'http://', "That isn't a valid stream URL."],
  ])(
    'replies privately, without "thinking" or starting the radio, for %s',
    async (_, station, message) => {
      stations = [];

      await run(station);

      expect(callbacks()).toEqual([
        {
          type: InteractionResponseType.ChannelMessageWithSource,
          data: { content: message, flags: MessageFlags.Ephemeral },
        },
      ]);
      expect(edits()).toEqual([]);
      expect(play).not.toHaveBeenCalled();
    },
  );

  it('shows "thinking" once the checks pass, then edits in what is playing', async () => {
    await run('jazz');

    expect(callbacks()).toEqual([
      { type: InteractionResponseType.DeferredChannelMessageWithSource },
    ]);
    expect(edits()).toEqual([{ content: PLAYING, allowed_mentions: { parse: [] } }]);
  });

  it('plays the channel the Gateway already has the caller in, without asking Discord', async () => {
    joinVoice('300', '200', '401');

    await run('jazz');

    expect(requested('/api/v10/guilds/300/voice-states/200')).toEqual([]);
    expect(edits()).toEqual([
      { content: 'Playing **101 SMOOTH JAZZ** in <#401>.', allowed_mentions: { parse: [] } },
    ]);
  });

  it('starts the radio without waiting for Discord to accept "thinking"', async () => {
    const otherwise = fetchMock.getMockImplementation()!;
    const accepted = Promise.withResolvers<void>();
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input).endsWith('/callback')) await accepted.promise;
      return otherwise(input, init);
    });

    const running = run('jazz');
    await vi.waitFor(() => expect(play).toHaveBeenCalledOnce());
    accepted.resolve();
    await running;

    expect(edits()).toEqual([{ content: PLAYING, allowed_mentions: { parse: [] } }]);
  });

  describe('when Discord refuses "thinking"', () => {
    beforeEach(() => {
      const otherwise = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (input, init) =>
        String(input).endsWith('/callback')
          ? new Response('Unknown interaction', { status: 404 })
          : otherwise(input, init),
      );
    });

    it('stops the radio it started, without logging a crash', async () => {
      await run('jazz');

      expect(play).toHaveBeenCalledOnce();
      expect(stop).toHaveBeenCalled();
      expect(callbacks()).toEqual([
        { type: InteractionResponseType.DeferredChannelMessageWithSource },
      ]);
      expect(edits()).toEqual([]);
      expect(console.error).not.toHaveBeenCalledWith(
        expect.objectContaining({ message: 'Command failed' }),
      );
    });

    it('stops a radio it is still starting as soon as Discord refuses, without waiting for the boot', async () => {
      const booted = Promise.withResolvers<string | undefined>();
      play.mockReturnValue(booted.promise);

      const running = run('jazz');
      await vi.waitFor(() => expect(stop).toHaveBeenCalled());
      booted.resolve(undefined);
      await running;

      expect(play).toHaveBeenCalledOnce();
      expect(edits()).toEqual([]);
    });

    it('stops the radio it started when its start throws after Discord refuses', async () => {
      play.mockRejectedValue(new Error('Gateway unavailable'));

      await run('jazz');

      expect(stop).toHaveBeenCalled();
      expect(edits()).toEqual([]);
    });

    it('leaves a radio that was already playing alone', async () => {
      isPlaying.mockResolvedValue(true);

      await run('jazz');

      expect(play).toHaveBeenCalledOnce();
      expect(stop).not.toHaveBeenCalled();
    });

    it('logs when the radio it started cannot be stopped', async () => {
      stop.mockRejectedValue(new Error('Gateway unavailable'));

      await run('jazz');

      expect(console.error).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Radio cleanup failed',
          guildId: '300',
          error: expect.objectContaining({ message: 'Gateway unavailable' }),
        }),
      );
    });
  });

  it('stops and replies without "thinking", even when Discord is slow to accept the reply', async () => {
    stop.mockResolvedValue(true);
    const otherwise = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((input, init) =>
      String(input).endsWith('/callback')
        ? new Promise((resolve, reject) => {
            setTimeout(() => resolve(new Response(null, { status: 204 })), 1_000);
            init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
          })
        : otherwise(input, init),
    );

    await handle(interaction(InteractionType.ApplicationCommand, command('stop')));

    expect(stop).toHaveBeenCalledOnce();
    expect(callbacks()).toEqual([
      {
        type: InteractionResponseType.ChannelMessageWithSource,
        data: { content: 'Stopped the radio.', allowed_mentions: { parse: [] } },
      },
    ]);
    expect(edits()).toEqual([]);
  });
});

describe('/radio autocomplete', () => {
  function typing(value: string) {
    return interaction(InteractionType.ApplicationCommandAutocomplete, {
      id: '1',
      type: ApplicationCommandType.ChatInput,
      name: 'radio',
      options: [
        {
          type: ApplicationCommandOptionType.Subcommand,
          name: 'play',
          options: [
            { type: ApplicationCommandOptionType.String, name: 'station', value, focused: true },
          ],
        },
      ],
    });
  }

  it('suggests stations matching what the user has typed', async () => {
    await handle(typing(' jazz '));

    expect(requested('/json/stations/search')[0]!.searchParams.get('name')).toBe('jazz');
    expect(callbacks()).toEqual([
      {
        type: InteractionResponseType.ApplicationCommandAutocompleteResult,
        data: {
          choices: [{ name: '101 SMOOTH JAZZ · US · MP3 · 192 kbps', value: JAZZ.stationuuid }],
        },
      },
    ]);
  });

  it('plays a station picked from suggestions without waiting on the directory', async () => {
    await handle(typing('jazz'));
    fetchMock.mockClear();
    answerUrlLookup(neverAnswered);

    await handle(interaction(InteractionType.ApplicationCommand, playCommand(JAZZ.stationuuid)));

    expect(play).toHaveBeenCalledExactlyOnceWith('300', '400', {
      name: '101 SMOOTH JAZZ',
      url: JAZZ_STREAM,
    });
    expect(edits()).toEqual([{ content: PLAYING, allowed_mentions: { parse: [] } }]);
  });

  it("starts the Guild's Radio early for someone in one of its voice channels", async () => {
    joinVoice('300', '200', '400');

    await handle(typing('jazz'));

    expect(startEarly).toHaveBeenCalledExactlyOnceWith('300');
  });

  it('starts nothing early for someone not in a voice channel', async () => {
    joinVoice('300', '201', '400');

    await handle(typing('jazz'));

    expect(startEarly).not.toHaveBeenCalled();
  });

  it('suggests stations without waiting for the early start', async () => {
    joinVoice('300', '200', '400');
    startEarly.mockReturnValue(new Promise(() => {}));

    await handle(typing('jazz'));

    expect(callbacks()).toHaveLength(1);
    expect(callbacks()[0].data.choices).toHaveLength(1);
  });

  it('still suggests stations when the early start cannot reach the Radio', async () => {
    joinVoice('300', '200', '400');
    startEarly.mockRejectedValue(new Error('Durable Object reset'));

    await handle(typing('jazz'));
    await vi.waitFor(() =>
      expect(console.error).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'Radio unreachable for early start', guildId: '300' }),
      ),
    );

    expect(callbacks()[0].data.choices).toHaveLength(1);
  });

  it('still suggests stations when the stored voice states cannot be read', async () => {
    vi.spyOn(env, 'cachedVoiceChannel').mockImplementation(() => {
      throw new Error('SQLITE_BUSY');
    });

    await handle(typing('jazz'));

    expect(startEarly).not.toHaveBeenCalled();
    expect(callbacks()[0].data.choices).toHaveLength(1);
  });

  it('suggests the same stations for the empty query without asking again', async () => {
    await handle(typing(''));
    await handle(typing(''));

    expect(requested('/json/stations/search')).toHaveLength(1);
    expect(callbacks()).toHaveLength(2);
    expect(callbacks()[1]).toEqual(callbacks()[0]);
  });

  it('suggests nothing when Radio Browser fails', async () => {
    fetchMock.mockImplementationOnce(async () => new Response('Down', { status: 502 }));

    await handle(typing('jazz'));

    expect(callbacks()).toEqual([
      { type: InteractionResponseType.ApplicationCommandAutocompleteResult, data: { choices: [] } },
    ]);
    expect(console.error).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Autocomplete failed',
        command: '/radio play',
        error: expect.objectContaining({ message: 'Radio Browser returned HTTP 502' }),
      }),
    );
  });
});

import type { APIApplicationCommandOptionChoice } from 'discord-api-types/v10';
import { CommandError } from '../commands/command.ts';
import { log, preview } from '../log.ts';
import type { Station } from './durable-object.ts';

const API_URL = 'https://all.api.radio-browser.info/json';
const HEADERS = { 'User-Agent': 'wasabi-bot/0.1' };
const STATION_ID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const MAX_CHOICES = 25;
const MAX_CHOICE_LENGTH = 100;
const MAX_RESULTS = 8;
const MAX_TAGS = 6;
const CACHE_TTL_MS = 5 * 60 * 1_000;
const CACHE_LIMIT = 200;

class TtlCache<T> {
  private readonly entries = new Map<string, { value: T; expiresAt: number }>();

  get(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: string, value: T) {
    this.entries.delete(key);
    this.entries.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS });
    if (this.entries.size > CACHE_LIMIT) this.entries.delete(this.entries.keys().next().value!);
  }
}

const suggestions = new TtlCache<APIApplicationCommandOptionChoice<string>[]>();
const stationsById = new TtlCache<Station>();

interface ApiStation {
  stationuuid: string;
  name: string;
  url: string;
  url_resolved: string;
  codec: string;
  bitrate: number;
  countrycode: string;
  tags: string;
  votes: number;
  clickcount: number;
}

async function radioBrowser<T>(path: string, signal: AbortSignal): Promise<T | undefined> {
  const response = await fetch(`${API_URL}${path}`, { headers: HEADERS, signal });
  if (response.status === 404) return undefined;
  if (!response.ok) throw new Error(`Radio Browser returned HTTP ${response.status}`);
  return response.json<T>();
}

async function search(by: { name: string } | { tag: string }, limit: number, signal: AbortSignal) {
  const params = new URLSearchParams({
    ...by,
    limit: String(limit),
    hidebroken: 'true',
    order: 'clickcount',
    reverse: 'true',
  });
  const stations = (await radioBrowser<ApiStation[]>(`/stations/search?${params}`, signal)) ?? [];
  for (const station of stations) {
    const listed = listedStation(station);
    if (listed) stationsById.set(station.stationuuid, listed);
  }
  return stations;
}

export async function findStation(input: string, signal: AbortSignal): Promise<Station> {
  if (/^https?:\/\//i.test(input)) {
    const url = URL.parse(input);
    if (!url) throw new CommandError("That isn't a valid stream URL.");
    return { name: url.host, url: url.href };
  }
  let station: Station | undefined;
  try {
    station = STATION_ID.test(input)
      ? await lookUpStation(input, signal)
      : await mostPlayed(input, signal);
  } catch (error) {
    log.error('Station lookup failed', { error, input: preview(input) });
    throw new CommandError("I couldn't reach the station directory. Try again in a moment.");
  }
  if (!station) throw new CommandError(`I couldn't find a station called "${input}".`);
  return station;
}

async function lookUpStation(id: string, signal: AbortSignal): Promise<Station | undefined> {
  const known = stationsById.get(id);
  if (known) {
    countPlay(id);
    return known;
  }
  const station = await radioBrowser<{ ok: boolean; name: string; url: string }>(
    `/url/${id}`,
    signal,
  );
  return station?.ok ? toStation(station.name, station.url) : undefined;
}

async function mostPlayed(query: string, signal: AbortSignal) {
  const matches = await Promise.all([
    search({ name: query }, 1, signal),
    search({ tag: query }, 1, signal),
  ]);
  const top = matches.flat().toSorted((a, b) => b.clickcount - a.clickcount)[0];
  if (!top) return undefined;
  const station = listedStation(top);
  if (station) countPlay(top.stationuuid);
  return station;
}

function listedStation(station: ApiStation): Station | undefined {
  const url = station.url_resolved || station.url;
  return url ? toStation(station.name, url) : undefined;
}

function toStation(name: string, url: string): Station {
  return { name: name.trim() || 'Unnamed station', url };
}

function countPlay(id: string) {
  fetch(`${API_URL}/url/${id}`, { headers: HEADERS }).catch(() => {});
}

export async function stationChoices(
  query: string,
  signal: AbortSignal,
): Promise<APIApplicationCommandOptionChoice<string>[]> {
  const key = queryKey(query);
  const cached = suggestions.get(key);
  if (cached) return cached;
  const stations = await search({ name: query }, MAX_CHOICES, signal);
  const choices = stations.map((station) => ({ name: label(station), value: station.stationuuid }));
  suggestions.set(key, choices);
  return choices;
}

function queryKey(query: string) {
  return query.trim().replace(/\s+/g, ' ').toLowerCase();
}

export async function searchStations(query: string, signal: AbortSignal) {
  const matches = await Promise.all([
    search({ name: query }, MAX_RESULTS, signal),
    search({ tag: query }, MAX_RESULTS, signal),
  ]);
  const unique = new Map(matches.flat().map((station) => [station.stationuuid, station]));
  return [...unique.values()]
    .toSorted((a, b) => b.clickcount - a.clickcount)
    .slice(0, MAX_RESULTS)
    .map(({ stationuuid, name, countrycode, codec, bitrate, tags, votes }) => ({
      id: stationuuid,
      name: name.trim(),
      country: countrycode,
      quality: [codec, bitrate ? `${bitrate} kbps` : ''].filter(Boolean).join(' '),
      tags: tags.split(',').filter(Boolean).slice(0, MAX_TAGS),
      votes,
    }));
}

function label({ name, codec, bitrate, countrycode }: ApiStation) {
  const details = [countrycode, codec, bitrate ? `${bitrate} kbps` : '']
    .filter(Boolean)
    .join(' · ');
  const suffix = details ? ` · ${details}` : '';
  const title = name.trim().replace(/\s+/g, ' ') || 'Unnamed station';
  const room = MAX_CHOICE_LENGTH - suffix.length;
  return (title.length > room ? `${title.slice(0, room - 1)}…` : title) + suffix;
}

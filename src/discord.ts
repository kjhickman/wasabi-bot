import {
  ApplicationCommandOptionType,
  RouteBases,
  Routes,
  type APIAttachment,
  type APIChatInputApplicationCommandInteractionData,
  type APIInteractionResponse,
  type APIInteractionResponseChannelMessageWithSource,
  type APIMessage,
  type RESTAPIAttachment,
  type RESTPatchAPIWebhookWithTokenMessageJSONBody,
  type RESTPostAPIChannelMessageJSONBody,
} from 'discord-api-types/v10';
import { log } from './log.ts';

export const MAX_MESSAGE_LENGTH = 2_000;
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
export const DISCORD_EPOCH_MS = 1_420_070_400_000;

export function discordFetch(
  route: string,
  { token, ...init }: RequestInit & { token?: string } = {},
) {
  const headers = new Headers(init.headers);
  if (token) headers.set('Authorization', `Bot ${token}`);
  return fetch(`${RouteBases.api}${route}`, { ...init, headers, redirect: 'manual' });
}

export async function responseDetails(response: Response) {
  const body = await response.text().catch(() => '');
  return { status: response.status, body: body.slice(0, 500) };
}

export function messageReader(token: string) {
  return async (channelId: string, limit: number, signal?: AbortSignal) => {
    const response = await discordFetch(`${Routes.channelMessages(channelId)}?limit=${limit}`, {
      signal: signal ?? null,
      token,
    });
    if (!response.ok) {
      log.warn('Chat history unavailable', { channelId, ...(await responseDetails(response)) });
      return undefined;
    }
    return response.json<APIMessage[]>();
  };
}

type MessageBody = RESTPostAPIChannelMessageJSONBody | RESTPatchAPIWebhookWithTokenMessageJSONBody;

export function messageRequest(message: MessageBody, files: File[]): RequestInit {
  if (files.length) return { body: multipartMessage(message, files) };
  return { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(message) };
}

function multipartMessage(message: MessageBody, files: File[]) {
  return multipart({ ...message, attachments: attachments(files) }, files);
}

export function multipartResponse(
  response: APIInteractionResponseChannelMessageWithSource,
  files: File[],
) {
  return multipart(
    {
      ...response,
      data: { ...response.data, attachments: attachments(files) },
    } satisfies APIInteractionResponse,
    files,
  );
}

function attachments(files: File[]): RESTAPIAttachment[] {
  return files.map((file, id) => ({ id, filename: file.name }));
}

function multipart(payload: APIInteractionResponse | MessageBody, files: File[]) {
  const body = new FormData();
  body.set('payload_json', JSON.stringify(payload));
  files.forEach((file, i) => body.set(`files[${i}]`, file));
  return body;
}

export async function download(
  { url, filename, content_type }: APIAttachment,
  signal: AbortSignal,
) {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(`Attachment download failed: ${response.status}`);
  return new File([await response.arrayBuffer()], filename, { type: content_type ?? '' });
}

export function snowflakeTime(id: string) {
  return Number(BigInt(id) >> 22n) + DISCORD_EPOCH_MS;
}

export function compareSnowflakes(a: string, b: string) {
  return a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
}

export function linkExpired(url: string) {
  const expiry = new URL(url).searchParams.get('ex');
  return expiry !== null && Number.parseInt(expiry, 16) * 1_000 <= Date.now();
}

export function stringOption(data: APIChatInputApplicationCommandInteractionData, name: string) {
  const option = data.options?.find((option) => option.name === name);
  return option?.type === ApplicationCommandOptionType.String ? option.value.trim() : '';
}

export function escapeMarkdown(text: string) {
  return text.replace(/[\\*_~`|>#[-]/g, '\\$&').replace(/^(\d+)\./, '$1\\.');
}

export function attachmentOption(
  data: APIChatInputApplicationCommandInteractionData,
  name: string,
) {
  const option = data.options?.find((option) => option.name === name);
  return option?.type === ApplicationCommandOptionType.Attachment
    ? data.resolved?.attachments?.[option.value]
    : undefined;
}

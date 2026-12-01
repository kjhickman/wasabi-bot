import type { APIUser } from 'discord-api-types/v10';

export function payloadOf(body: BodyInit | null | undefined) {
  return JSON.parse(
    body instanceof FormData ? (body.get('payload_json') as string) : (body as string),
  );
}

export function postedReply(path: string, init: RequestInit, id: string, author: APIUser) {
  return {
    id,
    channel_id: path.split('/').at(-2),
    author,
    content: payloadOf(init.body).content,
    mentions: [],
    attachments: [],
  };
}

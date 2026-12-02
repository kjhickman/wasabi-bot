import {
  GatewayDispatchEvents,
  type APIMessage,
  type GatewayDispatchPayload,
  type GatewayMessageUpdateDispatchData,
} from 'discord-api-types/v10';
import { compareSnowflakes, linkExpired } from '../discord.ts';

const KEPT_CHANNELS = 50;
const MESSAGES_PER_CHANNEL = 100;
const WINDOW = 50;
const WINDOW_LIMIT = 70;

export type ReadMessages = (
  channelId: string,
  limit: number,
  signal?: AbortSignal,
) => Promise<APIMessage[] | undefined>;

type Change =
  | { type: 'upsert'; message: APIMessage }
  | { type: 'edit'; message: GatewayMessageUpdateDispatchData }
  | { type: 'remove'; ids: string[] };

interface Channel {
  id: string;
  messages: APIMessage[];
  pending: Change[];
  hydrating: Promise<void> | undefined;
  anchorId: string | undefined;
}

export class Histories {
  private readonly read: ReadMessages;
  private readonly channels = new Map<string, Channel>();

  constructor(read: ReadMessages) {
    this.read = read;
  }

  async of(trigger: APIMessage, signal?: AbortSignal): Promise<APIMessage[]> {
    const history = this.anchorWindow(trigger, await this.load(trigger, signal));
    if (!history.some(hasExpiredLink)) return history;
    this.channels.delete(trigger.channel_id);
    return this.anchorWindow(trigger, await this.load(trigger, signal));
  }

  record(reply: APIMessage) {
    this.change(reply.channel_id, { type: 'upsert', message: reply });
  }

  apply(packet: GatewayDispatchPayload) {
    switch (packet.t) {
      case GatewayDispatchEvents.Ready:
        return this.channels.clear();
      case GatewayDispatchEvents.MessageCreate:
        return this.change(packet.d.channel_id, { type: 'upsert', message: packet.d });
      case GatewayDispatchEvents.MessageUpdate:
        return this.change(packet.d.channel_id, { type: 'edit', message: packet.d });
      case GatewayDispatchEvents.MessageDelete:
        return this.change(packet.d.channel_id, { type: 'remove', ids: [packet.d.id] });
      case GatewayDispatchEvents.MessageDeleteBulk:
        return this.change(packet.d.channel_id, { type: 'remove', ids: packet.d.ids });
    }
  }

  disconnected() {
    this.channels.clear();
  }

  private anchorWindow(trigger: APIMessage, messages: APIMessage[]) {
    const earlier = messages.filter((message) => compareSnowflakes(message.id, trigger.id) < 0);
    const channel = this.channels.get(trigger.channel_id);
    const anchorIndex = earlier.findIndex((message) => message.id === channel?.anchorId);
    const anchorHolds = anchorIndex !== -1 && earlier.length - anchorIndex + 1 <= WINDOW_LIMIT;
    const start = anchorHolds ? anchorIndex : Math.max(0, earlier.length + 1 - WINDOW);
    if (channel) channel.anchorId = earlier[start]?.id;
    return [...earlier.slice(start), trigger];
  }

  private change(channelId: string, change: Change) {
    const channel = this.touch(channelId);
    if (!channel) return;
    if (channel.hydrating) channel.pending.push(change);
    else applyChange(channel.messages, change);
  }

  private touch(channelId: string) {
    const channel = this.channels.get(channelId);
    if (channel) {
      this.channels.delete(channelId);
      this.channels.set(channelId, channel);
    }
    return channel;
  }

  private evictSettled() {
    const settled = [...this.channels.values()].filter((channel) => !channel.hydrating);
    for (const channel of settled.slice(0, Math.max(0, settled.length - KEPT_CHANNELS))) {
      this.channels.delete(channel.id);
    }
  }

  private async load(trigger: APIMessage, signal?: AbortSignal): Promise<APIMessage[]> {
    const channel = this.touch(trigger.channel_id);
    if (!channel) return this.hydrate(trigger, signal);
    if (channel.hydrating) {
      await channel.hydrating.catch(() => undefined);
      return this.load(trigger, signal);
    }
    return channel.messages.slice();
  }

  private async hydrate(trigger: APIMessage, signal?: AbortSignal) {
    const channel: Channel = {
      id: trigger.channel_id,
      messages: [],
      pending: [],
      hydrating: undefined,
      anchorId: undefined,
    };
    this.channels.set(channel.id, channel);
    channel.hydrating = this.fill(channel, trigger, signal);
    await channel.hydrating;
    return channel.messages.slice();
  }

  private async fill(channel: Channel, trigger: APIMessage, signal?: AbortSignal) {
    let fetched: APIMessage[] | undefined;
    try {
      fetched = await this.read(channel.id, MESSAGES_PER_CHANNEL, signal);
    } catch (error) {
      this.discard(channel);
      throw error;
    }
    if (!fetched) {
      this.discard(channel);
      return;
    }
    for (const message of [...fetched, trigger]) insert(channel.messages, message);
    for (const change of channel.pending) applyChange(channel.messages, change);
    channel.pending = [];
    channel.hydrating = undefined;
    this.touch(channel.id);
    this.evictSettled();
  }

  private discard(channel: Channel) {
    if (this.channels.get(channel.id) === channel) this.channels.delete(channel.id);
  }
}

function hasExpiredLink(message: APIMessage) {
  return (message.attachments ?? []).some((attachment) => linkExpired(attachment.url));
}

function applyChange(messages: APIMessage[], change: Change) {
  if (change.type === 'upsert') return insert(messages, change.message);
  if (change.type === 'edit') {
    const index = position(messages, change.message.id);
    const current = messages[index];
    if (current?.id === change.message.id) messages[index] = { ...current, ...change.message };
    return;
  }
  for (const id of change.ids) {
    const index = position(messages, id);
    if (messages[index]?.id === id) messages.splice(index, 1);
  }
}

function insert(messages: APIMessage[], message: APIMessage) {
  const index = position(messages, message.id);
  if (messages[index]?.id === message.id) messages[index] = message;
  else messages.splice(index, 0, message);
  if (messages.length > MESSAGES_PER_CHANNEL) {
    messages.splice(0, messages.length - MESSAGES_PER_CHANNEL);
  }
}

function position(messages: APIMessage[], id: string) {
  let low = 0;
  let high = messages.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (compareSnowflakes(messages[middle]!.id, id) < 0) low = middle + 1;
    else high = middle;
  }
  return low;
}

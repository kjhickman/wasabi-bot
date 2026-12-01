import {
  GatewayDispatchEvents,
  type APIMessage,
  type GatewayDispatchPayload,
  type GatewayMessageUpdateDispatchData,
} from 'discord-api-types/v10';

const CACHED_CHANNELS = 50;
const MESSAGES_PER_CHANNEL = 100;

type Fetch = () => Promise<APIMessage[] | undefined>;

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

export function compareSnowflakes(a: string, b: string) {
  return a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
}

export class ChannelCache {
  private readonly channels = new Map<string, Channel>();

  async load(channelId: string, trigger: APIMessage, fetchRecent: Fetch): Promise<APIMessage[]> {
    const channel = this.touch(channelId);
    if (!channel) return this.hydrate(channelId, trigger, fetchRecent);
    if (channel.hydrating) {
      await channel.hydrating.catch(() => undefined);
      return this.load(channelId, trigger, fetchRecent);
    }
    return channel.messages.slice();
  }

  apply(packet: GatewayDispatchPayload) {
    switch (packet.t) {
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

  record(message: APIMessage) {
    this.change(message.channel_id, { type: 'upsert', message });
  }

  forget(channelId: string) {
    this.channels.delete(channelId);
  }

  anchorIdOf(channelId: string) {
    return this.channels.get(channelId)?.anchorId;
  }

  setAnchorId(channelId: string, anchorId: string | undefined) {
    const channel = this.channels.get(channelId);
    if (channel) channel.anchorId = anchorId;
  }

  clear() {
    this.channels.clear();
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

  private async hydrate(channelId: string, trigger: APIMessage, fetchRecent: Fetch) {
    const channel: Channel = {
      id: channelId,
      messages: [],
      pending: [],
      hydrating: undefined,
      anchorId: undefined,
    };
    this.channels.set(channelId, channel);
    channel.hydrating = this.fill(channel, trigger, fetchRecent);
    await channel.hydrating;
    return channel.messages.slice();
  }

  private evictSettled() {
    const settled = [...this.channels.values()].filter((channel) => !channel.hydrating);
    for (const channel of settled.slice(0, Math.max(0, settled.length - CACHED_CHANNELS))) {
      this.channels.delete(channel.id);
    }
  }

  private async fill(channel: Channel, trigger: APIMessage, fetchRecent: Fetch) {
    let fetched: APIMessage[] | undefined;
    try {
      fetched = await fetchRecent();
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

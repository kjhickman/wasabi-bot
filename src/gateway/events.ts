import {
  GatewayDispatchEvents,
  type APIUser,
  type GatewayDispatchPayload,
  type GatewayInteractionCreateDispatch,
  type GatewayMessageCreateDispatch,
} from 'discord-api-types/v10';
import { addressesBot } from '../chat/index.ts';

export type AsksBotEvent = GatewayInteractionCreateDispatch | GatewayMessageCreateDispatch;

export function asksBot(packet: GatewayDispatchPayload, bot: APIUser): packet is AsksBotEvent {
  return (
    packet.t === GatewayDispatchEvents.InteractionCreate ||
    (packet.t === GatewayDispatchEvents.MessageCreate && addressesBot(packet.d, bot))
  );
}

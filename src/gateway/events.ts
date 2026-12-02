import {
  GatewayDispatchEvents,
  type APIUser,
  type GatewayDispatchPayload,
  type GatewayInteractionCreateDispatch,
  type GatewayMessageCreateDispatch,
} from 'discord-api-types/v10';
import { addressesBot } from '../chat/index.ts';

export type BotRequest = GatewayInteractionCreateDispatch | GatewayMessageCreateDispatch;

export function asksBot(packet: GatewayDispatchPayload, bot: APIUser): packet is BotRequest {
  return (
    packet.t === GatewayDispatchEvents.InteractionCreate ||
    (packet.t === GatewayDispatchEvents.MessageCreate && addressesBot(packet.d, bot))
  );
}

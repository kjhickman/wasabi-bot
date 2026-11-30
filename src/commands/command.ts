import {
  InteractionResponseType,
  type APIApplicationCommandAutocompleteInteraction,
  type APIApplicationCommandOptionChoice,
  type APIChatInputApplicationCommandInteractionData,
  type APIInteractionResponseCallbackData,
  type APIInteractionResponseChannelMessageWithSource,
  type APIMessageApplicationCommandInteractionData,
  type RESTPostAPIChatInputApplicationCommandsJSONBody,
  type RESTPostAPIContextMenuApplicationCommandsJSONBody,
} from 'discord-api-types/v10';
import type { CommandEnv } from '../env.ts';
import type { OpenAIClient } from '../openai.ts';
import type { UsageKind } from '../usage.ts';

export class CommandError extends Error {}

// Slash commands only upload files when deferred, since their replies are sent as edits.
export type CommandResponse = APIInteractionResponseChannelMessageWithSource & { files?: File[] };

export function reply(data: APIInteractionResponseCallbackData, files?: File[]): CommandResponse {
  return { type: InteractionResponseType.ChannelMessageWithSource, data, ...(files && { files }) };
}

export interface CommandContext {
  env: CommandEnv;
  signal: AbortSignal;
  userId?: string | undefined;
  guildId?: string | undefined;
  // Acknowledges the interaction partway through a command. Chat Replies have nothing to acknowledge.
  acknowledge?(): Promise<void>;
  // Only Commands that declare a Kind can call the model provider.
  openai?: never;
}

export interface ModelCommandContext extends Omit<CommandContext, 'openai'> {
  openai: OpenAIClient;
}

interface SlashCommandBase {
  definition: RESTPostAPIChatInputApplicationCommandsJSONBody;
  deferred?: boolean;
  textOnlyInChat?: boolean;
  autocomplete?(
    data: APIApplicationCommandAutocompleteInteraction['data'],
    env: CommandEnv,
    signal: AbortSignal,
  ): Promise<APIApplicationCommandOptionChoice[]>;
}

interface PlainSlashCommand extends SlashCommandBase {
  kind?: undefined;
  execute(
    data: APIChatInputApplicationCommandInteractionData,
    context: CommandContext,
  ): CommandResponse | Promise<CommandResponse>;
}

interface ModelSlashCommand extends SlashCommandBase {
  kind: UsageKind;
  execute(
    data: APIChatInputApplicationCommandInteractionData,
    context: ModelCommandContext,
  ): CommandResponse | Promise<CommandResponse>;
}

export type SlashCommand = PlainSlashCommand | ModelSlashCommand;

export interface MessageCommand {
  definition: RESTPostAPIContextMenuApplicationCommandsJSONBody;
  description: string;
  execute(
    data: APIMessageApplicationCommandInteractionData,
    context: CommandContext,
  ): CommandResponse | Promise<CommandResponse>;
}

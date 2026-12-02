import type {
  APIApplicationCommandAutocompleteInteraction,
  APIApplicationCommandOptionChoice,
  APIChatInputApplicationCommandInteractionData,
  APIMessageApplicationCommandInteractionData,
  RESTPostAPIChatInputApplicationCommandsJSONBody,
  RESTPostAPIContextMenuApplicationCommandsJSONBody,
} from 'discord-api-types/v10';
import type { CommandEnv } from '../env.ts';
import type { OpenAIClient } from '../openai.ts';
import type { UsageKind } from '../usage.ts';

export class CommandError extends Error {}

export interface CommandResult {
  content: string;
  files?: File[];
}

export interface CommandContext {
  env: CommandEnv;
  signal: AbortSignal;
  userId?: string | undefined;
  guildId?: string | undefined;
  inChat?: boolean | undefined;
  acknowledge?(): Promise<void>;
  openai?: never;
}

export type AutocompleteContext = Pick<CommandContext, 'env' | 'signal' | 'userId' | 'guildId'>;

export interface ModelCommandContext extends Omit<CommandContext, 'openai'> {
  openai: OpenAIClient;
}

interface SlashCommandBase {
  definition: RESTPostAPIChatInputApplicationCommandsJSONBody;
  deferred?: boolean;
  textOnlyInChat?: boolean;
  autocomplete?(
    data: APIApplicationCommandAutocompleteInteraction['data'],
    context: AutocompleteContext,
  ): Promise<APIApplicationCommandOptionChoice[]>;
}

interface PlainSlashCommand extends SlashCommandBase {
  kind?: undefined;
  execute(
    data: APIChatInputApplicationCommandInteractionData,
    context: CommandContext,
  ): CommandResult | Promise<CommandResult>;
}

interface ModelSlashCommand extends SlashCommandBase {
  kind: UsageKind;
  execute(
    data: APIChatInputApplicationCommandInteractionData,
    context: ModelCommandContext,
  ): CommandResult | Promise<CommandResult>;
}

export type SlashCommand = PlainSlashCommand | ModelSlashCommand;

export interface MessageCommand {
  definition: RESTPostAPIContextMenuApplicationCommandsJSONBody;
  description: string;
  execute(
    data: APIMessageApplicationCommandInteractionData,
    context: CommandContext,
  ): CommandResult | Promise<CommandResult>;
}

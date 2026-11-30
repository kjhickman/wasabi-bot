import { tracing } from 'cloudflare:workers';
import {
  ApplicationCommandOptionType,
  ApplicationCommandType,
  type APIApplicationCommandInteractionDataOption,
  type APIChatInputApplicationCommandInteractionData,
  type APIMessageApplicationCommandInteractionData,
} from 'discord-api-types/v10';
import { NOT_SET_UP, type OpenAIClient } from '../openai.ts';
import { caption } from './caption.ts';
import { choose } from './choose.ts';
import {
  CommandError,
  reply,
  type CommandContext,
  type CommandResponse,
  type MessageCommand,
  type SlashCommand,
} from './command.ts';
import { conch } from './conch.ts';
import { flip } from './flip.ts';
import { edit, imagine } from './image.ts';
import { mock } from './mock.ts';
import { radio } from './radio.ts';

const help = {
  definition: {
    name: 'help',
    description: "List the bot's commands.",
    type: ApplicationCommandType.ChatInput,
  },

  execute() {
    const lines = [
      ...commands.map(({ definition }) => `- \`/${definition.name}\`: ${definition.description}`),
      ...messageCommands.map(
        ({ definition, description }) =>
          `- **${definition.name}** (right-click a message, then Apps): ${description}`,
      ),
    ];
    return reply({ content: lines.join('\n') });
  },
} satisfies SlashCommand;

export const commands: SlashCommand[] = [conch, choose, caption, imagine, edit, flip, radio, help];
export const messageCommands: MessageCommand[] = [mock];

const commandsByName = new Map(commands.map((command) => [command.definition.name, command]));

export function getCommand(name: string) {
  return commandsByName.get(name);
}

export type CommandData =
  | APIChatInputApplicationCommandInteractionData
  | APIMessageApplicationCommandInteractionData;

export interface RunContext extends Omit<CommandContext, 'openai'> {
  openai: OpenAIClient | undefined;
}

export function runCommand(data: CommandData, context: RunContext): Promise<CommandResponse> {
  return tracing.enterSpan(commandName(data), async (span) => {
    try {
      const response = await dispatch(data, context);
      span.setAttribute('outcome', 'ok');
      return response;
    } catch (error) {
      span.setAttribute('outcome', error instanceof CommandError ? 'command_error' : 'error');
      throw error;
    }
  });
}

export function commandName(data: {
  type: ApplicationCommandType;
  name: string;
  options?: APIApplicationCommandInteractionDataOption[];
}) {
  if (data.type !== ApplicationCommandType.ChatInput) return data.name;
  const [subcommand] = data.options ?? [];
  return subcommand?.type === ApplicationCommandOptionType.Subcommand
    ? `/${data.name} ${subcommand.name}`
    : `/${data.name}`;
}

async function dispatch(
  data: CommandData,
  { openai, ...context }: RunContext,
): Promise<CommandResponse> {
  if (data.type === ApplicationCommandType.Message) {
    const command = messageCommands.find((command) => command.definition.name === data.name);
    if (command) return command.execute(data, context);
  } else {
    const command = getCommand(data.name);
    if (command?.kind) {
      if (!openai) throw new CommandError(NOT_SET_UP);
      return command.execute(data, { ...context, openai });
    }
    if (command) return command.execute(data, context);
  }
  throw new CommandError('Unknown command.');
}

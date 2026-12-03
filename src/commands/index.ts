import {
  ApplicationCommandOptionType,
  ApplicationCommandType,
  type APIApplicationCommandInteractionDataOption,
  type APIChatInputApplicationCommandInteractionData,
  type APIMessageApplicationCommandInteractionData,
} from 'discord-api-types/v10';
import { caption } from './caption.ts';
import { choose } from './choose.ts';
import type { MessageCommand, SlashCommand } from './command.ts';
import { conch } from './conch.ts';
import { flip } from './flip.ts';
import { edit, imagine } from './image.ts';
import { mock } from './mock.ts';
import { qr } from './qr.ts';
import { radio } from './radio.ts';
import { roll } from './roll.ts';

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
    return { content: lines.join('\n') };
  },
} satisfies SlashCommand;

export const commands: SlashCommand[] = [
  conch,
  choose,
  caption,
  imagine,
  edit,
  flip,
  roll,
  qr,
  radio,
  help,
];
export const messageCommands: MessageCommand[] = [mock];

export type CommandData =
  | APIChatInputApplicationCommandInteractionData
  | APIMessageApplicationCommandInteractionData;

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

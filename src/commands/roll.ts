import { ApplicationCommandOptionType, ApplicationCommandType } from 'discord-api-types/v10';
import { CommandError, type SlashCommand } from './command.ts';

const DEFAULT_DICE = '1d6';
const MAX_DICE = 20;
const MIN_SIDES = 2;
const MAX_SIDES = 100;
const NOTATION = /^(\d*)d(\d+)$/;

function parseDice(text: string) {
  const match = NOTATION.exec(text.trim().toLowerCase() || DEFAULT_DICE);
  const count = Number(match?.[1] || 1);
  const sides = Number(match?.[2]);
  if (!match || count < 1 || count > MAX_DICE || sides < MIN_SIDES || sides > MAX_SIDES) {
    throw new CommandError(
      `Roll dice like \`2d6\` or \`d20\`: 1 to ${MAX_DICE} dice with ${MIN_SIDES} to ${MAX_SIDES} sides.`,
    );
  }
  return { count, sides };
}

export const roll = {
  definition: {
    name: 'roll',
    description: 'Roll dice, like 2d6 or d20.',
    type: ApplicationCommandType.ChatInput,
    options: [
      {
        type: ApplicationCommandOptionType.String,
        name: 'dice',
        description: `Dice to roll as NdS, like 2d6 or d20 (default ${DEFAULT_DICE}).`,
        required: false,
        max_length: 20,
      },
    ],
  },

  execute(data) {
    const [option] = data.options ?? [];
    const { count, sides } = parseDice(
      option?.type === ApplicationCommandOptionType.String ? option.value : '',
    );
    const faces = Array.from({ length: count }, () => Math.floor(Math.random() * sides) + 1);
    const total = faces.reduce((sum, face) => sum + face, 0);
    const notation = `${count}d${sides}`;
    return {
      content:
        count === 1
          ? `🎲 ${notation}: **${total}**`
          : `🎲 ${notation}: ${faces.join(' + ')} = **${total}**`,
    };
  },
} satisfies SlashCommand;

import {
  ApplicationCommandOptionType,
  ApplicationCommandType,
  type APIApplicationCommandBasicOption,
  type APIApplicationCommandStringOption,
} from 'discord-api-types/v10';
import { CommandError, type SlashCommand } from './command.ts';

const MIN_OPTIONS = 2;
const MAX_OPTIONS = 7;
const MAX_PICKS = 6;

export const choose = {
  definition: {
    name: 'choose',
    description: 'Randomly pick from 2 to 7 options.',
    type: ApplicationCommandType.ChatInput,
    options: [
      ...Array.from({ length: MAX_OPTIONS }, (_, i): APIApplicationCommandStringOption => ({
        type: ApplicationCommandOptionType.String,
        name: `option${i + 1}`,
        description: `Option ${i + 1}`,
        required: i < MIN_OPTIONS,
        min_length: 1,
        max_length: 100,
      })),
      {
        type: ApplicationCommandOptionType.Integer,
        name: 'count',
        description: 'How many different options to pick (default 1)',
        min_value: 1,
        max_value: MAX_PICKS,
      },
    ] satisfies APIApplicationCommandBasicOption[],
  },

  execute(data) {
    const givenChoices: string[] = [];
    let count = 1;
    for (const option of data.options ?? []) {
      if (option.type === ApplicationCommandOptionType.String && option.value.trim()) {
        givenChoices.push(option.value.trim());
      }
      if (option.type === ApplicationCommandOptionType.Integer && option.name === 'count') {
        count = option.value;
      }
    }

    if (count === 1) {
      if (givenChoices.length < MIN_OPTIONS) {
        throw new CommandError(`Give me at least ${MIN_OPTIONS} options to choose from.`);
      }
      const choice = givenChoices[Math.floor(Math.random() * givenChoices.length)]!;
      return { content: `Choosing between: ${givenChoices.join(', ')}\nI choose **${choice}**!` };
    }

    const choices = [...new Set(givenChoices)];
    const needed = Math.max(MIN_OPTIONS, count);
    if (choices.length < needed) {
      throw new CommandError(`Give me at least ${needed} options to choose ${count} from.`);
    }
    const picks = pickDifferent(choices, count).map((pick) => `**${pick}**`);
    return {
      content: `Choosing ${count} between: ${choices.join(', ')}\nI choose ${listed(picks)}!`,
    };
  },
} satisfies SlashCommand;

function pickDifferent(choices: readonly string[], count: number) {
  const pool = [...choices];
  for (let i = 0; i < count; i++) {
    const j = i + Math.floor(Math.random() * (pool.length - i));
    [pool[i], pool[j]] = [pool[j]!, pool[i]!];
  }
  return pool.slice(0, count);
}

function listed(items: readonly string[]) {
  return `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
}

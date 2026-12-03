import {
  ApplicationCommandOptionType,
  ApplicationCommandType,
  type APIApplicationCommandInteractionDataOption,
} from 'discord-api-types/v10';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { choose } from '../src/commands/choose.ts';
import { CommandError } from '../src/commands/command.ts';

const option = (n: number, value: string): APIApplicationCommandInteractionDataOption => ({
  type: ApplicationCommandOptionType.String,
  name: `option${n}`,
  value,
});

function pick(options: APIApplicationCommandInteractionDataOption[] | undefined) {
  const data = { id: '1', type: ApplicationCommandType.ChatInput, name: 'choose' } as const;
  return choose.execute(options ? { ...data, options } : data);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('/choose', () => {
  it.each([
    [0, 'Halo'],
    [0.34, 'Minecraft'],
    [0.999999, 'Rocket League'],
  ])('maps random %s to %s with equal weight', (random, choice) => {
    vi.spyOn(Math, 'random').mockReturnValue(random);

    expect(pick([option(1, 'Halo'), option(2, ' Minecraft '), option(3, 'Rocket League')])).toEqual(
      {
        content: `Choosing between: Halo, Minecraft, Rocket League\nI choose **${choice}**!`,
      },
    );
  });

  it('counts a repeated option once', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.6);

    expect(pick([option(1, 'Halo'), option(2, 'Halo'), option(3, 'Minecraft')])).toEqual({
      content: 'Choosing between: Halo, Minecraft\nI choose **Minecraft**!',
    });
  });

  it.each<{ options: APIApplicationCommandInteractionDataOption[] | undefined }>([
    { options: undefined },
    { options: [option(1, 'Halo')] },
    { options: [option(1, 'Halo'), option(2, '   ')] },
  ])('rejects fewer than 2 options: %j', ({ options }) => {
    expect(() => pick(options)).toThrow(
      new CommandError('Give me at least 2 options to choose from.'),
    );
  });
});

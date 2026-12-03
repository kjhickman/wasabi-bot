import {
  ApplicationCommandOptionType,
  ApplicationCommandType,
  type APIApplicationCommandInteractionDataOption,
} from 'discord-api-types/v10';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { CommandError } from '../src/commands/command.ts';
import { roll } from '../src/commands/roll.ts';

function rollDice(dice?: string) {
  const data = { id: '1', type: ApplicationCommandType.ChatInput, name: 'roll' } as const;
  const options: APIApplicationCommandInteractionDataOption[] | undefined =
    dice === undefined
      ? undefined
      : [{ type: ApplicationCommandOptionType.String, name: 'dice', value: dice }];
  return roll.execute(options ? { ...data, options } : data);
}

function randomFaces(sides: number, ...faces: number[]) {
  const spy = vi.spyOn(Math, 'random');
  for (const face of faces) spy.mockReturnValueOnce((face - 1) / sides);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('/roll', () => {
  it.each([undefined, '', '  '])('rolls one six-sided die when dice is %j', (dice) => {
    randomFaces(6, 4);

    expect(rollDice(dice)).toEqual({ content: '🎲 1d6: **4**' });
  });

  it('adds up several dice and shows each one', () => {
    randomFaces(6, 3, 5);

    expect(rollDice('2d6')).toEqual({ content: '🎲 2d6: 3 + 5 = **8**' });
  });

  it.each([
    ['d8', '1d8', 8],
    [' 1D20 ', '1d20', 20],
    ['20d100', '20d100', 100],
    ['1d2', '1d2', 2],
  ])('reads %j as %s', (dice, notation, sides) => {
    vi.spyOn(Math, 'random').mockReturnValue(0.999999);

    const { content } = rollDice(dice);

    expect(content.startsWith(`🎲 ${notation}: `)).toBe(true);
    expect(content.endsWith(`**${Number(notation.split('d')[0]) * sides}**`)).toBe(true);
  });

  it('rolls faces from 1 to the number of sides', () => {
    vi.spyOn(Math, 'random').mockReturnValueOnce(0).mockReturnValueOnce(0.999999);

    expect(rollDice('2d20')).toEqual({ content: '🎲 2d20: 1 + 20 = **21**' });
  });

  it.each(['2x6', 'd', '2d', 'abc', '-1d6', '1.5d6', '0d6', '21d6', '1d1', '1d101', '2d6+1'])(
    'rejects %j with a friendly error',
    (dice) => {
      expect(() => rollDice(dice)).toThrow(
        new CommandError('Roll dice like `2d6` or `d20`: 1 to 20 dice with 2 to 100 sides.'),
      );
    },
  );
});

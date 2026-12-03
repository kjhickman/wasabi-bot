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

const count = (value: number): APIApplicationCommandInteractionDataOption => ({
  type: ApplicationCommandOptionType.Integer,
  name: 'count',
  value,
});

const games = [option(1, 'Halo'), option(2, 'Minecraft'), option(3, 'Rocket League')];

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

  it.each<{ options: APIApplicationCommandInteractionDataOption[] | undefined }>([
    { options: undefined },
    { options: [option(1, 'Halo')] },
    { options: [option(1, 'Halo'), option(2, '   ')] },
  ])('rejects fewer than 2 options: %j', ({ options }) => {
    expect(() => pick(options)).toThrow(
      new CommandError('Give me at least 2 options to choose from.'),
    );
  });

  it('offers a count of 1 to 6 picks after the options', () => {
    expect(choose.definition.options.at(-1)).toEqual({
      type: ApplicationCommandOptionType.Integer,
      name: 'count',
      description: expect.any(String),
      min_value: 1,
      max_value: 6,
    });
  });

  it('keeps the one-pick reply for a count of 1', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);

    expect(pick([...games, count(1)])).toEqual({
      content: 'Choosing between: Halo, Minecraft, Rocket League\nI choose **Minecraft**!',
    });
  });

  it.each<[number[], string]>([
    [[0.5, 0], 'I choose **Minecraft** and **Halo**!'],
    [[0, 0], 'I choose **Halo** and **Minecraft**!'],
    [[0.999999, 0.999999], 'I choose **Rocket League** and **Halo**!'],
  ])('picks 2 different options in random order for randoms %j', (randoms, choice) => {
    const random = vi.spyOn(Math, 'random');
    for (const value of randoms) random.mockReturnValueOnce(value);

    expect(pick([...games, count(2)])).toEqual({
      content: `Choosing 2 between: Halo, Minecraft, Rocket League\n${choice}`,
    });
  });

  it('lists 3 or more picks with commas before the last', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);

    expect(pick([...games, option(4, 'Portal'), count(3)])).toEqual({
      content:
        'Choosing 3 between: Halo, Minecraft, Rocket League, Portal\nI choose **Halo**, **Minecraft** and **Rocket League**!',
    });
  });

  it('picks every option when the count matches them', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);

    expect(pick([...games, count(3)])).toEqual({
      content:
        'Choosing 3 between: Halo, Minecraft, Rocket League\nI choose **Halo**, **Minecraft** and **Rocket League**!',
    });
  });

  it.each<{ options: APIApplicationCommandInteractionDataOption[]; message: string }>([
    { options: [...games, count(4)], message: 'Give me at least 4 options to choose 4 from.' },
    {
      options: [option(1, 'Halo'), option(2, '  '), option(3, 'Portal'), count(3)],
      message: 'Give me at least 3 options to choose 3 from.',
    },
    {
      options: [option(1, 'Halo'), count(2)],
      message: 'Give me at least 2 options to choose 2 from.',
    },
  ])('rejects too few options for the count: $message', ({ options, message }) => {
    expect(() => pick(options)).toThrow(new CommandError(message));
  });

  it.each<{ options: APIApplicationCommandInteractionDataOption[]; message: string }>([
    {
      options: [option(1, 'Halo'), option(2, ' Halo '), count(2)],
      message: 'Give me at least 2 options to choose 2 from.',
    },
    {
      options: [option(1, 'Halo'), option(2, 'Halo'), option(3, 'Portal'), count(3)],
      message: 'Give me at least 3 options to choose 3 from.',
    },
  ])('counts a repeated option once when picking several: $message', ({ options, message }) => {
    expect(() => pick(options)).toThrow(new CommandError(message));
  });

  it.each<[string, APIApplicationCommandInteractionDataOption[]]>([
    ['no count', [option(1, 'Halo'), option(2, 'Halo ')]],
    ['count 1', [option(1, 'Halo'), option(2, 'Halo'), count(1)]],
  ])('keeps repeated options for one pick like before with %s', (_, options) => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);

    expect(pick(options)).toEqual({ content: 'Choosing between: Halo, Halo\nI choose **Halo**!' });
  });

  it.each([
    [0.6, 'pizza'],
    [0.7, 'tacos'],
  ])(
    'weighs a repeated option by its copies for one pick: random %s picks %s',
    (random, choice) => {
      vi.spyOn(Math, 'random').mockReturnValue(random);

      expect(pick([option(1, 'pizza'), option(2, 'pizza'), option(3, 'tacos')])).toEqual({
        content: `Choosing between: pizza, pizza, tacos\nI choose **${choice}**!`,
      });
    },
  );

  it('never picks a repeated option twice', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);

    expect(pick([option(1, 'Halo'), option(2, ' Halo'), option(3, 'Portal'), count(2)])).toEqual({
      content: 'Choosing 2 between: Halo, Portal\nI choose **Halo** and **Portal**!',
    });
  });
});

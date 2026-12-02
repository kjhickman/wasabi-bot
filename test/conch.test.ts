import {
  ApplicationCommandOptionType,
  ApplicationCommandType,
  type APIApplicationCommandInteractionDataOption,
} from 'discord-api-types/v10';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { CommandError } from '../src/commands/command.ts';
import { conch } from '../src/commands/conch.ts';
import type { CommandEnv } from '../src/env.ts';
import type { CallOptions, Decision } from '../src/openai.ts';
import { choice, fakeOpenAI } from './fixtures/openai.ts';

const question = 'Is the sky blue?';
const questionOption = (value: string): APIApplicationCommandInteractionDataOption => ({
  type: ApplicationCommandOptionType.String,
  name: 'question',
  value,
});
const options = [questionOption(question)];
const failure = new CommandError("The conch couldn't answer. Try again.");

let openai: ReturnType<typeof fakeOpenAI>;
let decide: (options: CallOptions) => Decision | Promise<Decision>;

function ask(
  questionOptions: APIApplicationCommandInteractionDataOption[] | undefined,
  signal = new AbortController().signal,
) {
  const data = { id: '1', type: ApplicationCommandType.ChatInput, name: 'conch' } as const;
  return conch.execute(questionOptions ? { ...data, options: questionOptions } : data, {
    env: {} as CommandEnv,
    signal,
    openai,
  });
}

beforeEach(() => {
  decide = () => choice('yes');
  openai = fakeOpenAI({ decide: (_body, options) => decide(options) });
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('/conch', () => {
  it('asks for a decision of yes, no, or unsure, without retrying', async () => {
    let asked: CallOptions | undefined;
    decide = (options) => {
      asked = options;
      return choice('yes');
    };

    await ask(options);

    expect(openai.calls).toEqual([
      {
        operation: 'decide',
        body: expect.objectContaining({
          input: question,
          questions: [
            expect.objectContaining({
              type: 'choice',
              choices: [
                expect.objectContaining({ value: 'yes' }),
                expect.objectContaining({ value: 'no' }),
                expect.objectContaining({ value: 'unsure' }),
              ],
            }),
          ],
        }),
      },
    ]);
    expect(asked?.retries).toBe(0);
  });

  it.each([
    ['yes', 'Yes'],
    ['no', 'No'],
  ])('replies directly with %s without randomizing', async (answer, content) => {
    decide = () => choice(answer);

    expect(await ask(options)).toEqual({ content: `> ${question}\n${content}` });
  });

  it.each([
    [0, 'Yes'],
    [0.2, 'No'],
    [0.4, "I don't think so"],
    [0.6, 'Maybe'],
    [0.999999, 'Try asking again'],
  ] as const)('maps unsure to %s → %s', async (random, content) => {
    vi.mocked(Math.random).mockReturnValue(random);
    decide = () => choice('unsure');

    expect(await ask(options)).toEqual({ content: `> ${question}\n${content}` });
  });

  it('escapes formatting in the echoed question', async () => {
    expect(await ask([questionOption('Is *this* `ok` | [x] #1 > 2 ~ _ \\ end?')])).toEqual({
      content: '> Is \\*this\\* \\`ok\\` \\| \\[x] \\#1 \\> 2 \\~ \\_ \\\\ end?\nYes',
    });
  });

  it.each([
    ['- Is it?', '\\- Is it?'],
    ['-# Is it?', '\\-\\# Is it?'],
    ['1. Is it?', '1\\. Is it?'],
  ])(
    'escapes a question starting %s so it never renders as a list or subtext',
    async (asked, shown) => {
      expect(await ask([questionOption(asked)])).toEqual({ content: `> ${shown}\nYes` });
    },
  );

  it('echoes a question of exactly 200 characters uncut', async () => {
    const exact = 'a'.repeat(200);

    expect(await ask([questionOption(exact)])).toEqual({ content: `> ${exact}\nYes` });
  });

  it('cuts a long question in the echo but still asks the model all of it', async () => {
    const long = '🙂'.repeat(250);

    expect(await ask([questionOption(long)])).toEqual({ content: `> ${'🙂'.repeat(199)}…\nYes` });
    expect(openai.calls).toEqual([
      expect.objectContaining({ body: expect.objectContaining({ input: long }) }),
    ]);
  });

  it('cuts a question of 201 characters to 199 and an ellipsis', async () => {
    expect(await ask([questionOption('a'.repeat(201))])).toEqual({
      content: `> ${'a'.repeat(199)}…\nYes`,
    });
  });

  it('counts a long question in what reads as one character, so a joined emoji is never split', async () => {
    const family = '👨‍👩‍👧';

    expect(await ask([questionOption(family.repeat(201))])).toEqual({
      content: `> ${family.repeat(199)}…\nYes`,
    });
  });

  it('keeps a multi-line question on one quoted line, so its line breaks cannot fake an answer', async () => {
    expect(await ask([questionOption('Is it?\nYes\n\treally')])).toEqual({
      content: '> Is it? Yes really\nYes',
    });
  });

  it.each<{ options: APIApplicationCommandInteractionDataOption[] | undefined }>([
    { options: undefined },
    { options: [] },
    { options: [questionOption('')] },
    { options: [questionOption('   ')] },
    { options: [{ type: ApplicationCommandOptionType.Integer, name: 'question', value: 42 }] },
  ])('rejects a missing or invalid question: %j', async ({ options: invalidOptions }) => {
    await expect(ask(invalidOptions)).rejects.toEqual(
      new CommandError('Ask the conch a yes/no question.'),
    );
    expect(openai.calls).toEqual([]);
  });

  it('handles a failed decision', async () => {
    decide = () => Promise.reject(new Error('Upstream error'));

    await expect(ask(options)).rejects.toEqual(failure);
    expect(console.error).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Conch command failed', input: 'Is the sky blue?' }),
    );
  });

  it.each([
    {},
    { answers: [] },
    { answers: [null] },
    { answers: [{ type: 'refusal' }] },
    { answers: [{ type: 'predicate', probability: 1 }] },
    { answers: [{ type: 'choice', choice: 'maybe' }] },
    { answers: [{ type: 'choice', choice: true }] },
  ])('handles an invalid or refused decision without randomizing: %j', async (decision) => {
    decide = () => decision as unknown as Decision;

    await expect(ask(options)).rejects.toEqual(failure);
  });

  it('gives up when the caller deadline passes', async () => {
    const deadline = new AbortController();
    decide = () => new Promise(() => {});

    const answer = ask(options, deadline.signal);
    await vi.waitFor(() => expect(openai.calls).toHaveLength(1));
    deadline.abort();

    await expect(answer).rejects.toEqual(failure);
  });
});

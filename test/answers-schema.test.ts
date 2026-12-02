import { describe, expect, it } from 'vitest';
import { answersSchema } from '../.sandcastle/agent-workflows/rework/answers-schema.ts';

const answering = (answer: Record<string, unknown>) => ({
  answers: [{ kind: 'thread', id: 4772505334, reply: 'Done in 1dc9e65.', ...answer }],
});

describe('rework answers', () => {
  it('accepts a built decision as one line for the ticket', () => {
    expect(
      answersSchema.safeParse(
        answering({ decision: 'A Radio stops after 5 minutes of unknown Listeners.' }),
      ).success,
    ).toBe(true);
  });

  it('accepts an answer to a question, which records no decision', () => {
    expect(answersSchema.safeParse(answering({})).success).toBe(true);
  });

  it('refuses a decision spanning lines, which would break the ticket list', () => {
    expect(
      answersSchema.safeParse(answering({ decision: 'Stop after 5 minutes.\nAnd log it.' }))
        .success,
    ).toBe(false);
  });

  it('refuses a decision split by a carriage return, which would break the ticket list', () => {
    expect(
      answersSchema.safeParse(answering({ decision: 'Stop after 5 minutes.\rAnd log it.' }))
        .success,
    ).toBe(false);
  });

  it('refuses a blank decision, which would post an empty bullet', () => {
    expect(answersSchema.safeParse(answering({ decision: '  ' })).success).toBe(false);
  });
});

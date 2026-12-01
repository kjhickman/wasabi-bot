import { beforeEach, describe, expect, it } from 'vite-plus/test';
import { createUsage, pruneUsage, type Usage, type UsageKind } from '../src/usage.ts';
import { fakeOpenAI } from './fixtures/openai.ts';
import { sqlStorage } from './fixtures/sql.ts';

const MINUTE = 60 * 1_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const now = Date.UTC(2026, 10, 2, 12);
const signal = new AbortController().signal;

let sql: SqlStorage;
let clock: number;
let usage: Usage;

function fill(kind: UsageKind, userId: string, count: number) {
  for (let i = 0; i < count; i++) expect(usage.hold(kind, userId)).toMatchObject({ ok: true });
}

beforeEach(() => {
  sql = sqlStorage();
  clock = now;
  usage = createUsage(sql, fakeOpenAI(), () => clock);
});

describe('hold', () => {
  it('allows 50 images per person, then says when the oldest one expires', () => {
    clock = now - 20 * HOUR - 30 * MINUTE;
    fill('image', 'kyle', 1);
    clock = now;
    fill('image', 'kyle', 49);

    expect(usage.hold('image', 'kyle')).toEqual({
      ok: false,
      refusal: 'limited',
      reason: "You've used all 50 of your images for today. Try again in 3h 30m.",
    });
    expect(usage.hold('image', 'sam')).toMatchObject({ ok: true });
  });

  it('allows 100 images across everyone', () => {
    clock = now - DAY + 30_000;
    fill('image', 'kyle', 1);
    clock = now;
    fill('image', 'kyle', 49);
    fill('image', 'sam', 50);

    expect(usage.hold('image', 'alex')).toEqual({
      ok: false,
      refusal: 'limited',
      reason: "I've used all 100 of my images for today across everyone. Try again in 1m.",
    });
  });

  it('counts requests separately from images, with double the limits', () => {
    fill('image', 'kyle', 50);
    fill('text', 'kyle', 100);

    expect(usage.hold('text', 'kyle')).toEqual({
      ok: false,
      refusal: 'limited',
      reason: "You've used all 100 of your requests for today. Try again in 24h 0m.",
    });
    fill('text', 'sam', 100);
    expect(usage.hold('text', 'alex')).toEqual({
      ok: false,
      refusal: 'limited',
      reason: "I've used all 200 of my requests for today across everyone. Try again in 24h 0m.",
    });
  });

  it('forgets Uses once they are a day old', () => {
    fill('image', 'kyle', 50);

    clock = now + DAY - 1;
    expect(usage.hold('image', 'kyle')).toMatchObject({ ok: false });
    clock = now + DAY;
    expect(usage.hold('image', 'kyle')).toMatchObject({ ok: true });
  });

  it("refuses without a model provider, and doesn't count the refusal", () => {
    const unconfigured = createUsage(sql, undefined, () => clock);

    for (let i = 0; i < 100; i++) {
      expect(unconfigured.hold('text', 'kyle')).toEqual({
        ok: false,
        refusal: 'not_set_up',
        reason: "That isn't set up yet.",
      });
    }
    fill('text', 'kyle', 100);
  });
});

describe('settle', () => {
  it('refunds a Use whose client was never called, freeing its slot', () => {
    fill('image', 'kyle', 49);
    const use = held('image', 'kyle');

    expect(use.settle()).toBe('refunded');

    fill('image', 'kyle', 1);
    expect(usage.hold('image', 'kyle')).toMatchObject({ ok: false, refusal: 'limited' });
  });

  it('keeps a Use counted once its client was called, whatever came back', async () => {
    usage = createUsage(
      sql,
      fakeOpenAI({ respond: () => Promise.reject(new Error('502 Bad Gateway')) }),
      () => clock,
    );
    fill('text', 'kyle', 99);
    const use = held('text', 'kyle');

    await expect(use.openai.respond({ input: 'hi' }, { signal })).rejects.toThrow('502');
    expect(use.settle()).toBe('counted');

    expect(usage.hold('text', 'kyle')).toMatchObject({ ok: false, refusal: 'limited' });
  });

  it("doesn't count a call made after its signal was aborted", async () => {
    const openai = fakeOpenAI();
    usage = createUsage(sql, openai, () => clock);
    const use = held('image', 'kyle');
    const aborted = AbortSignal.abort(new Error('Out of time'));

    await expect(
      use.openai.generateImage({ prompt: 'a frog' }, { signal: aborted }),
    ).rejects.toThrow('Out of time');

    expect(openai.calls).toEqual([]);
    expect(use.settle()).toBe('refunded');
  });

  it('closes the client, and settles only once', async () => {
    const openai = fakeOpenAI();
    usage = createUsage(sql, openai, () => clock);
    fill('text', 'kyle', 99);
    const use = held('text', 'kyle');
    expect(use.settle()).toBe('refunded');

    await expect(use.openai.decide({ input: 'hi' } as never, { signal })).rejects.toThrow();

    expect(openai.calls).toEqual([]);
    expect(use.settle()).toBe('refunded');
    fill('text', 'kyle', 1);
    expect(usage.hold('text', 'kyle')).toMatchObject({ ok: false, refusal: 'limited' });
  });
});

describe('pruneUsage', () => {
  it('deletes Uses older than a day', () => {
    const justBeforePrune = now - 1;
    clock = now - DAY;
    fill('image', 'kyle', 50);
    clock = now - DAY + 1;
    fill('image', 'sam', 50);

    clock = justBeforePrune;
    expect(usage.hold('image', 'kyle')).toMatchObject({ ok: false, refusal: 'limited' });

    pruneUsage(sql, now);

    expect(usage.hold('image', 'kyle')).toMatchObject({ ok: true });
    expect(usage.hold('image', 'sam')).toMatchObject({ ok: false, refusal: 'limited' });
  });
});

function held(kind: UsageKind, userId: string) {
  const hold = usage.hold(kind, userId);
  if (!hold.ok) throw new Error(`Expected a Use, got: ${hold.reason}`);
  return hold.use;
}

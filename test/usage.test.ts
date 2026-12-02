import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { createUsage, pruneUsage, type Usage, type Use } from '../src/usage.ts';
import { fakeOpenAI } from './fixtures/openai.ts';
import { sqlStorage } from './fixtures/sql.ts';
import { useUp, usesLeft } from './fixtures/usage.ts';

const MINUTE = 60 * 1_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const now = Date.UTC(2026, 10, 2, 12);
const signal = new AbortController().signal;

let sql: SqlStorage;
let clock: number;
let usage: Usage;
const time = () => clock;

const ask = (use: Use) => use.openai.respond({ input: 'hi' }, { signal });
const nothing = () => 'done';

beforeEach(() => {
  sql = sqlStorage();
  clock = now;
  usage = createUsage(sql, fakeOpenAI(), time);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

function refundFails(sql: SqlStorage): SqlStorage {
  return {
    exec(query: string, ...bindings: unknown[]) {
      if (query.startsWith('DELETE FROM usage')) throw new Error('SQLITE_FULL');
      return sql.exec(query, ...(bindings as SqlStorageValue[]));
    },
  } as SqlStorage;
}

describe('withUse', () => {
  it('allows 50 images per person, then says when the oldest one expires, without running the work', async () => {
    clock = now - 20 * HOUR - 30 * MINUTE;
    await useUp(sql, 'image', 'kyle', 1, time);
    clock = now;
    await useUp(sql, 'image', 'kyle', 49, time);
    const work = vi.fn(nothing);

    expect(await usage.withUse('image', 'kyle', work)).toEqual({
      ok: false,
      refusal: 'limited',
      reason: "You've used all 50 of your images for today. Try again in 3h 30m.",
    });
    expect(work).not.toHaveBeenCalled();
    expect(await usage.withUse('image', 'sam', nothing)).toEqual({ ok: true, value: 'done' });
  });

  it('allows 100 images across everyone, without running the work', async () => {
    clock = now - DAY + 30_000;
    await useUp(sql, 'image', 'kyle', 1, time);
    clock = now;
    await useUp(sql, 'image', 'kyle', 49, time);
    await useUp(sql, 'image', 'sam', 50, time);
    const work = vi.fn(nothing);

    expect(await usage.withUse('image', 'alex', work)).toEqual({
      ok: false,
      refusal: 'limited',
      reason: "I've used all 100 of my images for today across everyone. Try again in 1m.",
    });
    expect(work).not.toHaveBeenCalled();
  });

  it('counts text Uses separately from image Uses, with double the limits', async () => {
    await useUp(sql, 'image', 'kyle', 50, time);
    await useUp(sql, 'text', 'kyle', 100, time);

    expect(await usage.withUse('text', 'kyle', nothing)).toEqual({
      ok: false,
      refusal: 'limited',
      reason: "You've used all 100 of your requests for today. Try again in 24h 0m.",
    });
    await useUp(sql, 'text', 'sam', 100, time);
    expect(await usage.withUse('text', 'alex', nothing)).toEqual({
      ok: false,
      refusal: 'limited',
      reason: "I've used all 200 of my requests for today across everyone. Try again in 24h 0m.",
    });
  });

  it('forgets Uses once they are a day old', async () => {
    await useUp(sql, 'image', 'kyle', 50, time);

    clock = now + DAY - 1;
    expect(await usesLeft(sql, 'image', 'kyle', time)).toBe(0);
    clock = now + DAY;
    expect(await usesLeft(sql, 'image', 'kyle', time)).toBe(50);
  });

  it('refuses without a model provider, holding nothing and running nothing', async () => {
    const unconfigured = createUsage(sql, undefined, time);
    const work = vi.fn(nothing);

    for (let i = 0; i < 100; i++) {
      expect(await unconfigured.withUse('text', 'kyle', work)).toEqual({
        ok: false,
        refusal: 'not_set_up',
        reason: "That isn't set up yet.",
      });
    }
    expect(work).not.toHaveBeenCalled();
    expect(await usesLeft(sql, 'text', 'kyle', time)).toBe(100);
  });

  it('holds the Use before the work starts, so two at once both see each other', async () => {
    await useUp(sql, 'text', 'kyle', 99, time);

    const [first, second] = await Promise.all([
      usage.withUse('text', 'kyle', ask),
      usage.withUse('text', 'kyle', ask),
    ]);

    expect(first.ok).toBe(true);
    expect(second).toMatchObject({ ok: false, refusal: 'limited' });
  });

  it('refunds a Use whose client was never called, freeing its slot', async () => {
    await useUp(sql, 'image', 'kyle', 49, time);

    expect(await usage.withUse('image', 'kyle', (use) => use.settle())).toEqual({
      ok: true,
      value: 'refunded',
    });

    expect(await usesLeft(sql, 'image', 'kyle', time)).toBe(1);
  });

  it('keeps a Use counted once its client was called, even when the call fails', async () => {
    usage = createUsage(
      sql,
      fakeOpenAI({ respond: () => Promise.reject(new Error('502 Bad Gateway')) }),
      time,
    );

    const held = await usage.withUse('text', 'kyle', async (use) => {
      await ask(use).catch(() => undefined);
      return use.settle();
    });

    expect(held).toEqual({ ok: true, value: 'counted' });
    expect(await usesLeft(sql, 'text', 'kyle', time)).toBe(99);
  });

  it("doesn't count a call made after its signal was aborted", async () => {
    const openai = fakeOpenAI();
    usage = createUsage(sql, openai, time);
    const aborted = AbortSignal.abort(new Error('Out of time'));

    const held = await usage.withUse('image', 'kyle', async (use) => {
      await expect(
        use.openai.generateImage({ prompt: 'a frog' }, { signal: aborted }),
      ).rejects.toThrow('Out of time');
      return use.settle();
    });

    expect(openai.calls).toEqual([]);
    expect(held).toEqual({ ok: true, value: 'refunded' });
  });

  it('settles a Use the work never settled, and closes its client', async () => {
    const openai = fakeOpenAI();
    usage = createUsage(sql, openai, time);
    let kept: Use | undefined;

    await usage.withUse('text', 'kyle', (use) => (kept = use));

    await expect(kept!.openai.decide({ input: 'hi' } as never, { signal })).rejects.toThrow(
      'already settled',
    );
    expect(openai.calls).toEqual([]);
    expect(kept!.settle()).toBe('refunded');
    expect(await usesLeft(sql, 'text', 'kyle', time)).toBe(100);
  });

  it('settles once when the work settles early and the Use is settled again as it ends', async () => {
    await useUp(sql, 'text', 'kyle', 99, time);

    const held = await usage.withUse('text', 'kyle', (use) => [use.settle(), use.settle()]);

    expect(held).toEqual({ ok: true, value: ['refunded', 'refunded'] });
    await useUp(sql, 'text', 'sam', 100, time);
    expect(await usesLeft(sql, 'text', 'kyle', time)).toBe(1);
  });

  it('settles a Use whose work threw, then rethrows the error', async () => {
    await useUp(sql, 'text', 'kyle', 99, time);

    await expect(
      usage.withUse('text', 'kyle', () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');

    expect(await usesLeft(sql, 'text', 'kyle', time)).toBe(1);
  });

  it('keeps a Use counted when the work threw after calling its client', async () => {
    await expect(
      usage.withUse('text', 'kyle', async (use) => {
        await ask(use);
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');

    expect(await usesLeft(sql, 'text', 'kyle', time)).toBe(99);
  });

  it('covers work with a Use of the same Kind, holding no second Use and leaving the cover open', async () => {
    const openai = fakeOpenAI();
    usage = createUsage(sql, openai, time);

    const held = await usage.withUse('text', 'kyle', async (cover) => {
      const inner = await usage.withUse(
        'text',
        'kyle',
        async (use) => {
          await ask(use);
          return use.settle();
        },
        cover,
      );
      await ask(cover);
      return { inner, cover: cover.settle() };
    });

    expect(held).toEqual({
      ok: true,
      value: { inner: { ok: true, value: 'covered' }, cover: 'counted' },
    });
    expect(openai.calls).toHaveLength(2);
    expect(await usesLeft(sql, 'text', 'kyle', time)).toBe(99);
  });

  it('holds a separate Use when the cover is of another Kind', async () => {
    await usage.withUse('text', 'kyle', (cover) =>
      usage.withUse(
        'image',
        'kyle',
        (use) => use.openai.generateImage({ prompt: 'a frog' }, { signal }),
        cover,
      ),
    );

    expect(await usesLeft(sql, 'image', 'kyle', time)).toBe(49);
    expect(await usesLeft(sql, 'text', 'kyle', time)).toBe(100);
  });

  it('logs a settle that fails, reports no settlement, and still returns the result', async () => {
    usage = createUsage(refundFails(sql), fakeOpenAI(), time);

    const held = await usage.withUse('image', 'kyle', (use) => ({ use: use.settle() }));

    expect(held).toEqual({ ok: true, value: { use: undefined } });
    expect(console.error).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        message: 'Settling a Use failed',
        kind: 'image',
        userId: 'kyle',
        error: expect.objectContaining({ message: 'SQLITE_FULL' }),
      }),
    );
    expect(await usesLeft(sql, 'image', 'kyle', time)).toBe(49);
  });

  it("rethrows the work's error when settling after it also fails", async () => {
    usage = createUsage(refundFails(sql), fakeOpenAI(), time);

    await expect(
      usage.withUse('text', 'kyle', () => Promise.reject(new Error('boom'))),
    ).rejects.toThrow('boom');

    expect(console.error).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: 'Settling a Use failed' }),
    );
  });
});

describe('pruneUsage', () => {
  it('deletes Uses older than a day', async () => {
    const justBeforePrune = now - 1;
    clock = now - DAY;
    await useUp(sql, 'image', 'kyle', 50, time);
    clock = now - DAY + 1;
    await useUp(sql, 'image', 'sam', 50, time);

    clock = justBeforePrune;
    pruneUsage(sql, now);

    expect(await usesLeft(sql, 'image', 'kyle', time)).toBe(50);
    expect(await usesLeft(sql, 'image', 'sam', time)).toBe(0);
  });
});

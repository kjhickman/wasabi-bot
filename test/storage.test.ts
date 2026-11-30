import { describe, expect, it } from 'vite-plus/test';
import { claim, prune } from '../src/storage.ts';
import { createUsage } from '../src/usage.ts';
import { fakeOpenAI } from './fixtures/openai.ts';
import { sqlStorage } from './fixtures/sql.ts';

const MINUTE = 60 * 1_000;
const DAY = 24 * 60 * MINUTE;
const now = Date.UTC(2026, 10, 2, 12);

describe('claim', () => {
  it('claims an ID only once', () => {
    const sql = sqlStorage();

    expect(claim(sql, '500', now)).toBe(true);
    expect(claim(sql, '500', now)).toBe(false);
    expect(claim(sql, '501', now)).toBe(true);
  });
});

describe('prune', () => {
  it('prunes Uses too', () => {
    const sql = sqlStorage();
    let clock = now - DAY;
    const usage = createUsage(sql, fakeOpenAI(), () => clock);
    for (let i = 0; i < 100; i++) usage.hold('text', 'kyle');

    prune(sql, now);

    clock = now - 1;
    expect(usage.hold('text', 'kyle')).toMatchObject({ ok: true });
  });

  it('forgets claims after 15 minutes', () => {
    const sql = sqlStorage();
    claim(sql, '500', now - 15 * MINUTE);
    claim(sql, '501', now - 15 * MINUTE + 1);

    prune(sql, now);

    expect(claim(sql, '500', now)).toBe(true);
    expect(claim(sql, '501', now)).toBe(false);
  });
});

import { createUsage, type Use, type UsageKind } from '../../src/usage.ts';
import { fakeOpenAI } from './openai.ts';

const signal = new AbortController().signal;

export async function useUp(
  sql: SqlStorage,
  kind: UsageKind,
  userId: string,
  count: number,
  clock: () => number = Date.now,
) {
  const used = await spend(sql, kind, userId, count, clock);
  if (used < count) throw new Error(`Only ${used} of ${count} ${kind} Uses were left`);
}

export function usesLeft(
  sql: SqlStorage,
  kind: UsageKind,
  userId: string,
  clock: () => number = Date.now,
) {
  return spend(sql, kind, userId, Infinity, clock);
}

async function spend(
  sql: SqlStorage,
  kind: UsageKind,
  userId: string,
  count: number,
  clock: () => number,
) {
  const usage = createUsage(sql, fakeOpenAI(), clock);
  let used = 0;
  while (used < count) {
    const held = await usage.withUse(kind, userId, callModel);
    if (!held.ok) break;
    used++;
  }
  return used;
}

async function callModel(use: Use) {
  if (use.kind === 'image') await use.openai.generateImage({ prompt: 'a frog' }, { signal });
  else await use.openai.respond({ input: 'hi' }, { signal });
}

import { log } from './log.ts';
import { NOT_SET_UP, type CallOptions, type OpenAIClient } from './openai.ts';

const USAGE_WINDOW_MS = 24 * 60 * 60 * 1_000;
const LIMITS = {
  image: { user: 50, shared: 100, label: 'images' },
  text: { user: 100, shared: 200, label: 'requests' },
};

export type UsageKind = keyof typeof LIMITS;

export type Settlement = 'counted' | 'refunded' | 'covered';

export interface Use {
  kind: UsageKind;
  openai: OpenAIClient;
  settle(): Settlement | undefined;
}

export type Refusal = { ok: false; refusal: 'not_set_up' | 'limited'; reason: string };
export type Held<T> = { ok: true; value: T } | Refusal;

export interface Usage {
  withUse<T>(
    kind: UsageKind,
    userId: string,
    work: (use: Use) => T | Promise<T>,
    cover?: Use,
  ): Promise<Held<T>>;
}

export function createUsage(
  sql: SqlStorage,
  openai: OpenAIClient | undefined,
  clock: () => number = Date.now,
): Usage {
  function hold(kind: UsageKind, userId: string, cover: Use | undefined): Use | Refusal {
    if (!openai) return { ok: false, refusal: 'not_set_up', reason: NOT_SET_UP };
    if (cover?.kind === kind) return { kind, openai: cover.openai, settle: () => 'covered' };
    const now = clock();
    const limited = limitReason(sql, kind, userId, now);
    if (limited) return { ok: false, refusal: 'limited', reason: limited };
    const { id } = sql
      .exec<{ id: number }>(
        'INSERT INTO usage (kind, user_id, at) VALUES (?, ?, ?) RETURNING id',
        kind,
        userId,
        now,
      )
      .one();
    let counted = false;
    let settlement: { as: Settlement | undefined } | undefined;
    const markCounted = ({ signal }: CallOptions) => {
      if (settlement) throw new Error(`This ${kind} Use is already settled`);
      signal.throwIfAborted();
      counted = true;
    };
    const client: OpenAIClient = {
      async respond(body, options) {
        markCounted(options);
        return openai.respond(body, options);
      },
      async decide(body, options) {
        markCounted(options);
        return openai.decide(body, options);
      },
      async generateImage(body, options) {
        markCounted(options);
        return openai.generateImage(body, options);
      },
      async editImage(body, options) {
        markCounted(options);
        return openai.editImage(body, options);
      },
    };
    const settle = () => {
      if (settlement) return settlement.as;
      settlement = { as: undefined };
      try {
        if (!counted) sql.exec('DELETE FROM usage WHERE id = ?', id);
        settlement.as = counted ? 'counted' : 'refunded';
      } catch (error) {
        log.error('Settling a Use failed', { kind, userId, error });
      }
      return settlement.as;
    };
    return { kind, openai: client, settle };
  }

  return {
    async withUse(kind, userId, work, cover) {
      const use = hold(kind, userId, cover);
      if ('ok' in use) return use;
      try {
        return { ok: true, value: await work(use) };
      } finally {
        use.settle();
      }
    },
  };
}

export function migrateUsage(sql: SqlStorage) {
  sql.exec(
    'CREATE TABLE IF NOT EXISTS usage (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, user_id TEXT NOT NULL, at INTEGER NOT NULL)',
  );
  sql.exec('CREATE INDEX IF NOT EXISTS usage_kind_at ON usage (kind, at)');
}

export function pruneUsage(sql: SqlStorage, now = Date.now()) {
  sql.exec('DELETE FROM usage WHERE at <= ?', now - USAGE_WINDOW_MS);
}

function limitReason(sql: SqlStorage, kind: UsageKind, userId: string, now: number) {
  const { user, shared, label } = LIMITS[kind];
  const since = now - USAGE_WINDOW_MS;
  const mine = sql
    .exec<{ count: number; oldest: number | null }>(
      'SELECT COUNT(*) AS count, MIN(at) AS oldest FROM usage WHERE kind = ? AND at > ? AND user_id = ?',
      kind,
      since,
      userId,
    )
    .one();
  if (mine.count >= user) {
    return `You've used all ${user} of your ${label} for today. Try again in ${formatDuration(mine.oldest! + USAGE_WINDOW_MS - now)}.`;
  }
  const everyone = sql
    .exec<{ count: number; oldest: number | null }>(
      'SELECT COUNT(*) AS count, MIN(at) AS oldest FROM usage WHERE kind = ? AND at > ?',
      kind,
      since,
    )
    .one();
  if (everyone.count >= shared) {
    return `I've used all ${shared} of my ${label} for today across everyone. Try again in ${formatDuration(everyone.oldest! + USAGE_WINDOW_MS - now)}.`;
  }
  return undefined;
}

function formatDuration(ms: number) {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  const hours = Math.floor(minutes / 60);
  return hours ? `${hours}h ${minutes % 60}m` : `${minutes}m`;
}

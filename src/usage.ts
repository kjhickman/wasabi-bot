import { NOT_SET_UP, type CallOptions, type OpenAIClient } from './openai.ts';

const USAGE_WINDOW_MS = 24 * 60 * 60 * 1_000;
const LIMITS = {
  image: { user: 50, shared: 100, label: 'images' },
  text: { user: 100, shared: 200, label: 'requests' },
};

export type UsageKind = keyof typeof LIMITS;
export type Taken = { ok: true; refund(): void } | { ok: false; reason: string };

// A Use is recorded when it's held, so one that is never settled stays counted.
export interface Use {
  kind: UsageKind;
  // The first call that reaches it with a live signal counts the Use.
  openai: OpenAIClient;
  // Refunds the Use if its client was never called, then closes the client.
  settle(): 'counted' | 'refunded';
}

export type Hold =
  | { ok: true; use: Use }
  | { ok: false; refusal: 'not_set_up' | 'limited'; reason: string };

export interface Usage {
  hold(kind: UsageKind, userId: string): Hold;
}

export function createUsage(
  sql: SqlStorage,
  openai: OpenAIClient | undefined,
  clock: () => number = Date.now,
): Usage {
  return {
    // Nothing here awaits, so the Durable Object can't run another hold between the limit
    // checks and the insert.
    hold(kind, userId) {
      if (!openai) return { ok: false, refusal: 'not_set_up', reason: NOT_SET_UP };
      const taken = takeUsage(sql, kind, userId, clock());
      if (!taken.ok) return { ok: false, refusal: 'limited', reason: taken.reason };
      let sent = false;
      let settled = false;
      const send = ({ signal }: CallOptions) => {
        if (settled) throw new Error(`This ${kind} Use is already settled`);
        signal.throwIfAborted();
        sent = true;
      };
      const client: OpenAIClient = {
        async respond(body, options) {
          send(options);
          return openai.respond(body, options);
        },
        async decide(body, options) {
          send(options);
          return openai.decide(body, options);
        },
        async generateImage(body, options) {
          send(options);
          return openai.generateImage(body, options);
        },
        async editImage(body, options) {
          send(options);
          return openai.editImage(body, options);
        },
      };
      const settle = () => {
        if (!settled && !sent) taken.refund();
        settled = true;
        return sent ? 'counted' : 'refunded';
      };
      return { ok: true, use: { kind, openai: client, settle } };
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

// Commands still take Uses this way until they hold them instead. The Durable Object runs one
// event at a time, so the check and the insert can't interleave with another.
export function takeUsage(
  sql: SqlStorage,
  kind: UsageKind,
  userId: string,
  now = Date.now(),
): Taken {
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
    return {
      ok: false,
      reason: `You've used all ${user} of your ${label} for today. Try again in ${formatDuration(mine.oldest! + USAGE_WINDOW_MS - now)}.`,
    };
  }
  const everyone = sql
    .exec<{ count: number; oldest: number | null }>(
      'SELECT COUNT(*) AS count, MIN(at) AS oldest FROM usage WHERE kind = ? AND at > ?',
      kind,
      since,
    )
    .one();
  if (everyone.count >= shared) {
    return {
      ok: false,
      reason: `I've used all ${shared} of my ${label} for today across everyone. Try again in ${formatDuration(everyone.oldest! + USAGE_WINDOW_MS - now)}.`,
    };
  }
  const { id } = sql
    .exec<{ id: number }>(
      'INSERT INTO usage (kind, user_id, at) VALUES (?, ?, ?) RETURNING id',
      kind,
      userId,
      now,
    )
    .one();
  return { ok: true, refund: () => void sql.exec('DELETE FROM usage WHERE id = ?', id) };
}

function formatDuration(ms: number) {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  const hours = Math.floor(minutes / 60);
  return hours ? `${hours}h ${minutes % 60}m` : `${minutes}m`;
}

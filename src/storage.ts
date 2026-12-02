import { migrateVoiceStates } from './gateway/voice-states.ts';
import { migrateUsage, pruneUsage } from './usage.ts';

const SEEN_TTL_MS = 15 * 60 * 1_000;

export function migrate(sql: SqlStorage) {
  sql.exec('CREATE TABLE IF NOT EXISTS seen (id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)');
  migrateUsage(sql);
  migrateVoiceStates(sql);
}

export function prune(sql: SqlStorage, now = Date.now()) {
  sql.exec('DELETE FROM seen WHERE expires_at <= ?', now);
  pruneUsage(sql, now);
}

export function claim(sql: SqlStorage, id: string, now = Date.now()) {
  const inserted = sql
    .exec(
      'INSERT OR IGNORE INTO seen (id, expires_at) VALUES (?, ?) RETURNING id',
      id,
      now + SEEN_TTL_MS,
    )
    .toArray();
  return inserted.length > 0;
}

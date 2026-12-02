import {
  GatewayDispatchEvents,
  Routes,
  type APIUser,
  type GatewayDispatchPayload,
  type GatewayVoiceStateUpdateData,
  type RESTGetAPIGatewayBotResult,
} from 'discord-api-types/v10';
import { discordFetch } from '../discord.ts';
import type { Env } from '../env.ts';
import { log } from '../log.ts';
import { GatewayConnection, type SessionFate, type Session } from './connection.ts';

const WATCHDOG_MS = 30_000;
const RETRY_BASE_MS = 1_000;
const MAX_BACKOFF_MS = 5 * 60 * 1_000;
const DISCOVERY_TIMEOUT_MS = 5_000;
const MIN_RATE_LIMIT_WAIT_MS = 60_000;
const IDENTIFY_COOLDOWN_MS = 6_000;
const STAGING_TIME_LIMIT_MS = 2 * 60 * 60 * 1_000;
const SESSION_START_RESERVE = 5;
const FAILURES_BEFORE_NEW_SESSION = 3;
const RECORD_KEY = 'lifecycle';

interface LifecycleRecord {
  started: boolean;
  stopAt: number | null;
  session: Session | null;
  retryAt: number;
  failures: number;
  identifyAfter: number;
  error: string | null;
}

interface Attempt {
  connection: GatewayConnection | undefined;
}

interface Wait {
  until?: number;
  error?: string;
  endSession?: boolean;
}

export interface LifecycleStatus {
  started: boolean;
  connected: boolean;
  retryAt: string | null;
  stopAt: string | null;
  lastHeartbeatAck: number | null;
  lastEvent: string | null;
  error: string | null;
}

export interface LifecycleOptions {
  storage: Pick<DurableObjectStorage, 'kv' | 'getAlarm' | 'setAlarm' | 'deleteAlarm'>;
  env: Pick<Env, 'GATEWAY_MODE' | 'DISCORD_BOT_TOKEN' | 'GATEWAY_CONTROL_TOKEN'>;
  waitUntil(promise: Promise<unknown>): void;
  received(packet: GatewayDispatchPayload, bot: APIUser): void;
  dropped(): void;
  clock?: () => number;
}

export interface Lifecycle {
  start(): Promise<LifecycleStatus>;
  stop(): Promise<LifecycleStatus>;
  tick(): Promise<LifecycleStatus>;
  status(): LifecycleStatus;
  updateVoiceState(data: GatewayVoiceStateUpdateData): boolean;
  botId(): string | undefined;
}

export function createLifecycle({
  storage,
  env,
  waitUntil,
  received,
  dropped,
  clock = Date.now,
}: LifecycleOptions): Lifecycle {
  const record: LifecycleRecord = storage.kv.get<LifecycleRecord>(RECORD_KEY) ?? {
    started: env.GATEWAY_MODE === 'prod',
    stopAt: null,
    session: null,
    retryAt: 0,
    failures: 0,
    identifyAfter: 0,
    error: null,
  };
  let current: Attempt | undefined;
  let lastEvent: string | null = null;

  function save(changes: Partial<LifecycleRecord> = {}) {
    Object.assign(record, changes);
    storage.kv.put(RECORD_KEY, record);
  }

  function status(): LifecycleStatus {
    const connection = current?.connection;
    const { started, retryAt, stopAt, error } = record;
    return {
      started,
      connected: connection?.connected ?? false,
      retryAt: retryAt > clock() ? new Date(retryAt).toISOString() : null,
      stopAt: stopAt === null ? null : new Date(stopAt).toISOString(),
      lastHeartbeatAck: connection?.lastAck ?? null,
      lastEvent,
      error,
    };
  }

  async function armAlarm() {
    const armed = await storage.getAlarm();
    const now = clock();
    let next = now + WATCHDOG_MS;
    if (record.retryAt > now) next = Math.min(next, record.retryAt);
    if (armed === null || armed > next) await storage.setAlarm(next);
  }

  function disconnect(fate: SessionFate) {
    current?.connection?.close(fate);
    current = undefined;
    dropped();
  }

  async function stopWith(error: string | null) {
    if (error) log.error('Gateway stopped itself', { reason: error });
    else log.info('Gateway stopped');
    save({ started: false, stopAt: null, session: null, retryAt: 0, error });
    disconnect('end-session');
    await storage.deleteAlarm();
  }

  function retry({ until = 0, error, endSession = false }: Wait = {}) {
    disconnect('keep-session');
    const failures = record.failures + 1;
    const backoff = Math.min(MAX_BACKOFF_MS, RETRY_BASE_MS * 2 ** failures);
    save({
      failures,
      session: endSession || failures >= FAILURES_BEFORE_NEW_SESSION ? null : record.session,
      retryAt: Math.max(record.retryAt, until, clock() + backoff),
      error: error ?? record.error ?? 'Gateway disconnected; reconnect scheduled.',
    });
    waitUntil(armAlarm());
  }

  async function tick() {
    try {
      return await check();
    } catch (error) {
      if (record.started) await armAlarm();
      throw error;
    }
  }

  async function check() {
    if (!record.started) return status();
    if (record.stopAt !== null && clock() >= record.stopAt) {
      log.info('Gateway reached its time limit');
      await stopWith(null);
      return status();
    }
    const token = env.DISCORD_BOT_TOKEN;
    if (!token || !env.GATEWAY_CONTROL_TOKEN) {
      await stopWith(
        'Set DISCORD_BOT_TOKEN and GATEWAY_CONTROL_TOKEN before starting the Gateway.',
      );
      return status();
    }
    save();
    await armAlarm();
    if (!record.started) return status();
    if (current?.connection && !current.connection.alive) {
      log.warn('Gateway connection died without closing');
      retry();
    }
    if (current || record.retryAt > clock()) return status();
    const attempt: Attempt = { connection: undefined };
    current = attempt;
    waitUntil(connect(attempt, token));
    return status();
  }

  async function connect(attempt: Attempt, token: string) {
    const superseded = () => attempt !== current;
    try {
      const response = await discordFetch(Routes.gatewayBot(), {
        token,
        signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
      });
      if (superseded()) return;
      if (response.status === 401 || response.status === 403) {
        return await stopWith(
          `Discord rejected Gateway discovery (${response.status}); check DISCORD_BOT_TOKEN.`,
        );
      }
      if (!response.ok) {
        log.warn('Gateway discovery failed', { status: response.status });
        return retry({ until: response.status === 429 ? rateLimitedUntil(response) : 0 });
      }

      const gateway = await response.json<RESTGetAPIGatewayBotResult>();
      if (superseded()) return;
      if (gateway.shards > 1) {
        return await stopWith(
          'Discord recommends multiple shards; this deployment supports one shard.',
        );
      }
      const { session, identifyAfter } = record;
      if (!session && gateway.session_start_limit.remaining <= SESSION_START_RESERVE) {
        log.warn('Gateway is out of session starts', { ...gateway.session_start_limit });
        return retry({
          until: clock() + gateway.session_start_limit.reset_after,
          error: 'Waiting for the Discord session-start allowance to reset.',
        });
      }
      if (!session && identifyAfter > clock()) return retry({ until: identifyAfter });
      attempt.connection = open(token, session?.resumeGatewayUrl ?? gateway.url, session);
    } catch (error) {
      if (superseded()) return;
      log.warn('Gateway connection attempt failed', { error });
      retry();
    }
  }

  function rateLimitedUntil(response: Response) {
    const retryAfter = Number(response.headers.get('Retry-After'));
    const wait = Number.isFinite(retryAfter) ? retryAfter * 1_000 : 0;
    return clock() + Math.max(MIN_RATE_LIMIT_WAIT_MS, wait);
  }

  function open(token: string, url: string, session: Session | null) {
    const connection: GatewayConnection = new GatewayConnection({
      token,
      url,
      session,
      onIdentify: () => {
        save({ identifyAfter: clock() + IDENTIFY_COOLDOWN_MS });
      },
      onDispatch: (packet) => {
        const { session } = connection;
        lastEvent = packet.t;
        if (
          packet.t === GatewayDispatchEvents.Ready ||
          packet.t === GatewayDispatchEvents.Resumed
        ) {
          log.info(packet.t === GatewayDispatchEvents.Ready ? 'Gateway ready' : 'Gateway resumed', {
            afterFailures: record.failures,
          });
          save({ session, failures: 0, retryAt: 0, error: null });
        } else {
          record.session = session;
        }
        if (session) received(packet, session.user);
      },
      onClose: (meaning, code, reason) => {
        if (meaning === 'fatal') {
          void stopWith(
            `Discord closed the Gateway (${code}); check the bot token, intents, and shard configuration, then start it again.`,
          );
          return;
        }
        const resumable = meaning === 'resumable';
        retry({ endSession: !resumable });
        const { failures, retryAt } = record;
        log.warn('Gateway disconnected', { code, reason, resumable, failures, retryAt });
      },
      onReconnect: () => {
        log.info("Gateway reconnecting at Discord's request");
        disconnect('keep-session');
        waitUntil(tick());
      },
    });
    return connection;
  }

  return {
    async start() {
      save({
        started: true,
        stopAt: env.GATEWAY_MODE === 'staging' ? clock() + STAGING_TIME_LIMIT_MS : null,
        retryAt: 0,
        failures: 0,
        error: null,
      });
      return tick();
    },
    async stop() {
      await stopWith(null);
      return status();
    },
    tick,
    status,
    updateVoiceState(data) {
      const connection = current?.connection;
      if (!connection?.connected) return false;
      connection.updateVoiceState(data);
      return true;
    },
    botId() {
      return record.session?.user.id;
    },
  };
}

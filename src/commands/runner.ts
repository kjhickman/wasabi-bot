import { tracing } from 'cloudflare:workers';
import {
  ApplicationCommandType,
  type APIApplicationCommandAutocompleteInteraction,
  type APIApplicationCommandOptionChoice,
} from 'discord-api-types/v10';
import type { CommandEnv } from '../env.ts';
import { log, preview } from '../log.ts';
import type { OpenAIClient } from '../openai.ts';
import type { Usage, Use } from '../usage.ts';
import {
  CommandError,
  type CommandContext,
  type CommandResult,
  type MessageCommand,
  type SlashCommand,
} from './command.ts';
import {
  commandName,
  commands as defaultCommands,
  messageCommands as defaultMessageCommands,
  type CommandData,
} from './index.ts';

export interface CommandSet {
  commands?: readonly SlashCommand[];
  messageCommands?: readonly MessageCommand[];
}

export interface Caller {
  userId: string;
  guildId?: string | undefined;
  cover?: Use | undefined;
  inChat?: boolean | undefined;
}

export interface Deferral {
  budgetMs: number;
  send(): Promise<boolean>;
}

export interface RunOptions {
  signal?: AbortSignal;
  budgetMs?: number;
  defer?: Deferral;
}

export type RunResult =
  | { outcome: 'ok'; result: CommandResult; deferred: boolean }
  | { outcome: 'command_error'; message: string; deferred: boolean }
  | { outcome: 'refused'; refusal: 'unknown' | 'not_set_up' | 'limited'; reason: string }
  | { outcome: 'error' };

export interface Runner {
  readonly commands: readonly SlashCommand[];
  run(data: CommandData, caller: Caller, options: RunOptions): Promise<RunResult>;
  autocomplete(
    data: APIApplicationCommandAutocompleteInteraction['data'],
    signal: AbortSignal,
  ): Promise<APIApplicationCommandOptionChoice[]>;
}

type Execute = (context: CommandContext) => CommandResult | Promise<CommandResult>;
type Settle = () => 'counted' | 'refunded' | 'covered';

const UNKNOWN: RunResult = { outcome: 'refused', refusal: 'unknown', reason: 'Unknown command.' };
const timeoutError = () => new DOMException('Timed out', 'TimeoutError');
const deferralRefused = () => new Error('Discord did not accept the deferral');

export function createRunner(env: CommandEnv, usage: Usage, registry: CommandSet = {}): Runner {
  const { commands: slashCommands = defaultCommands, messageCommands = defaultMessageCommands } =
    registry;
  const slashByName = new Map(slashCommands.map((command) => [command.definition.name, command]));
  const messageByName = new Map(
    messageCommands.map((command) => [command.definition.name, command]),
  );

  function executeRun(
    data: CommandData,
    { userId, guildId, inChat }: Caller,
    deferred: boolean,
    execute: Execute,
    options: RunOptions,
    settle?: Settle,
  ): Promise<RunResult> {
    const command = commandName(data);
    return tracing.enterSpan(command, async (span) => {
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const arm = (ms: number | undefined) => {
        clearTimeout(timer);
        timer = undefined;
        if (ms === undefined) return;
        if (ms <= 0) {
          controller.abort(timeoutError());
          return;
        }
        timer = setTimeout(() => controller.abort(timeoutError()), ms);
      };

      const { defer } = options;
      let deferral: Promise<boolean> | undefined;
      const startDefer = () => {
        if (deferral) return deferral;
        if (!defer || controller.signal.aborted) return Promise.resolve(false);
        arm(defer.budgetMs);
        const fail = () => {
          controller.abort(deferralRefused());
          return false;
        };
        try {
          deferral = defer.send().then((ok) => (ok ? true : fail()), fail);
        } catch {
          deferral = Promise.resolve(fail());
        }
        return deferral;
      };

      const signal = options.signal
        ? AbortSignal.any([options.signal, controller.signal])
        : controller.signal;
      const acknowledge = defer
        ? async () => {
            if (!(await startDefer())) throw deferralRefused();
          }
        : undefined;

      let result: Exclude<RunResult, { outcome: 'refused' }>;
      try {
        if (deferred && defer) startDefer();
        else arm(options.budgetMs);
        const context = {
          env,
          signal,
          userId,
          guildId,
          ...(inChat && { inChat }),
          ...(acknowledge && { acknowledge }),
        };
        result = { outcome: 'ok', result: await execute(context), deferred: false };
      } catch (error) {
        if (error instanceof CommandError) {
          result = { outcome: 'command_error', message: error.message, deferred: false };
        } else {
          if (!signal.aborted) {
            const input = 'options' in data ? preview(JSON.stringify(data.options)) : undefined;
            log.error('Command failed', { command, userId, guildId, error, input });
          }
          result = { outcome: 'error' };
        }
      } finally {
        clearTimeout(timer);
        if (settle) {
          try {
            span.setAttribute('use', settle());
          } catch (error) {
            log.error('Settling a Use failed', { command, userId, guildId, error });
          }
        }
      }

      if (deferral) {
        const accepted = await deferral;
        if (!accepted) result = { outcome: 'error' };
        else if (result.outcome !== 'error') result = { ...result, deferred: true };
      }
      span.setAttribute('outcome', result.outcome);
      return result;
    });
  }

  return {
    commands: slashCommands,

    run(data, caller, options) {
      if (data.type === ApplicationCommandType.Message) {
        const command = messageByName.get(data.name);
        if (!command) return Promise.resolve(UNKNOWN);
        return executeRun(
          data,
          caller,
          false,
          (context) => command.execute(data, context),
          options,
        );
      }
      const command = slashByName.get(data.name);
      if (!command) return Promise.resolve(UNKNOWN);
      const deferred = command.deferred ?? false;
      if (!command.kind) {
        return executeRun(
          data,
          caller,
          deferred,
          (context) => command.execute(data, context),
          options,
        );
      }
      const { cover } = caller;
      let use: { openai: OpenAIClient; settle: Settle };
      if (cover?.kind === command.kind) {
        use = { openai: cover.openai, settle: () => 'covered' };
      } else {
        const hold = usage.hold(command.kind, caller.userId);
        if (!hold.ok) {
          return Promise.resolve({
            outcome: 'refused',
            refusal: hold.refusal,
            reason: hold.reason,
          });
        }
        use = hold.use;
      }
      const { openai, settle } = use;
      const execute: Execute = (context) => command.execute(data, { ...context, openai });
      return executeRun(data, caller, deferred, execute, options, settle);
    },

    autocomplete(data, signal) {
      const command = slashByName.get(data.name);
      if (!command?.autocomplete) return Promise.resolve([]);
      return command.autocomplete(data, env, signal).catch((error: unknown) => {
        log.error('Autocomplete failed', { command: commandName(data), error });
        return [];
      });
    },
  };
}

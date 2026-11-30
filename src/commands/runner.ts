import { tracing } from 'cloudflare:workers';
import { ApplicationCommandType } from 'discord-api-types/v10';
import type { CommandEnv } from '../env.ts';
import { log, preview } from '../log.ts';
import type { OpenAIClient } from '../openai.ts';
import type { Usage, Use } from '../usage.ts';
import { CommandError, type CommandContext, type CommandResponse } from './command.ts';
import { commandName, getCommand, messageCommands, type CommandData } from './index.ts';

export interface Caller {
  userId: string;
  guildId?: string | undefined;
  // A Chat Reply's Use, which covers the Commands it runs of the same Kind.
  cover?: Use | undefined;
}

export type RunResult =
  | { outcome: 'ok'; response: CommandResponse }
  | { outcome: 'command_error'; message: string }
  | { outcome: 'error' };

export type Admission =
  | {
      ok: true;
      deferred: boolean;
      // Never rejects, and settles the Command's Use, so every admitted Command must be run.
      run(signal: AbortSignal, acknowledge?: () => Promise<void>): Promise<RunResult>;
    }
  | { ok: false; refusal: 'unknown' | 'not_set_up' | 'limited'; reason: string };

export interface Runner {
  // Makes every refusal before anything is acknowledged.
  admit(data: CommandData, caller: Caller): Admission;
}

type Execute = (context: CommandContext) => CommandResponse | Promise<CommandResponse>;
type Settle = () => 'counted' | 'refunded' | 'covered';

export function createRunner(env: CommandEnv, usage: Usage): Runner {
  const prepareRun = (
    data: CommandData,
    { userId, guildId }: Caller,
    deferred: boolean,
    execute: Execute,
    settle?: Settle,
  ): Admission => ({
    ok: true,
    deferred,
    run(signal, acknowledge) {
      const command = commandName(data);
      return tracing.enterSpan(command, async (span) => {
        let result: RunResult;
        try {
          const context = { env, signal, userId, guildId, ...(acknowledge && { acknowledge }) };
          result = { outcome: 'ok', response: await execute(context) };
        } catch (error) {
          if (error instanceof CommandError) {
            result = { outcome: 'command_error', message: error.message };
          } else {
            // A Command stopped by its signal, like when Discord refuses "thinking", didn't crash.
            if (!signal.aborted) {
              const input = 'options' in data ? preview(JSON.stringify(data.options)) : undefined;
              log.error('Command failed', { command, userId, guildId, error, input });
            }
            result = { outcome: 'error' };
          }
        } finally {
          if (settle) {
            try {
              span.setAttribute('use', settle());
            } catch (error) {
              log.error('Settling a Use failed', { command, userId, guildId, error });
            }
          }
        }
        span.setAttribute('outcome', result.outcome);
        return result;
      });
    },
  });

  return {
    admit(data, caller) {
      if (data.type === ApplicationCommandType.Message) {
        const command = messageCommands.find((command) => command.definition.name === data.name);
        if (!command) return unknown;
        return prepareRun(data, caller, false, (context) => command.execute(data, context));
      }
      const command = getCommand(data.name);
      if (!command) return unknown;
      const deferred = command.deferred ?? false;
      if (!command.kind) {
        return prepareRun(data, caller, deferred, (context) => command.execute(data, context));
      }
      const { cover } = caller;
      let use: { openai: OpenAIClient; settle: Settle };
      if (cover?.kind === command.kind) {
        // Whoever holds the covering Use settles it.
        use = { openai: cover.openai, settle: () => 'covered' };
      } else {
        const hold = usage.hold(command.kind, caller.userId);
        if (!hold.ok) return { ok: false, refusal: hold.refusal, reason: hold.reason };
        use = hold.use;
      }
      const { openai, settle } = use;
      const execute: Execute = (context) => command.execute(data, { ...context, openai });
      return prepareRun(data, caller, deferred, execute, settle);
    },
  };
}

const unknown: Admission = { ok: false, refusal: 'unknown', reason: 'Unknown command.' };

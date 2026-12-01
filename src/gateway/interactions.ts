import { tracing } from 'cloudflare:workers';
import {
  ApplicationCommandType,
  InteractionResponseType,
  InteractionType,
  MessageFlags,
  Routes,
  type APIApplicationCommandAutocompleteInteraction,
  type APIApplicationCommandInteraction,
  type APIInteraction,
  type APIInteractionResponse,
  type APIInteractionResponseCallbackData,
  type RESTPatchAPIWebhookWithTokenMessageJSONBody,
} from 'discord-api-types/v10';
import { reply } from '../commands/command.ts';
import { commandName, getCommand } from '../commands/index.ts';
import type { Runner } from '../commands/runner.ts';
import { attach, discordFetch, multipart, responseDetails, snowflakeTime } from '../discord.ts';
import type { CommandEnv } from '../env.ts';
import { log } from '../log.ts';
import { claim } from '../storage.ts';

const RESPONSE_WINDOW_MS = 3_000;
const CALLBACK_BUDGET_MS = 750;
const CALLBACK_TIMEOUT_MS = 10_000;
const DEFERRED_BUDGET_MS = 120_000;

export interface InteractionOptions {
  env: CommandEnv;
  sql: SqlStorage;
  runner: Runner;
}

export async function handleInteraction(interaction: APIInteraction, options: InteractionOptions) {
  if (
    interaction.type !== InteractionType.ApplicationCommand &&
    interaction.type !== InteractionType.ApplicationCommandAutocomplete
  ) {
    return;
  }
  const name = commandName(interaction.data);
  const spanPrefix =
    interaction.type === InteractionType.ApplicationCommand ? 'interaction' : 'autocomplete';
  return tracing.enterSpan(`${spanPrefix} ${name}`, (span) =>
    answer(interaction, name, options, span),
  );
}

async function answer(
  interaction: APIApplicationCommandInteraction | APIApplicationCommandAutocompleteInteraction,
  name: string,
  { env, sql, runner }: InteractionOptions,
  span: Span,
) {
  const user = interaction.member?.user ?? interaction.user;
  const interactionFields = {
    command: name,
    interactionId: interaction.id,
    guildId: interaction.guild_id,
  };
  if (!user) {
    span.setAttribute('outcome', 'no_user');
    log.warn('Interaction arrived without a user', interactionFields);
    return;
  }
  const context = { ...interactionFields, userId: user.id };
  const createdAt = snowflakeTime(interaction.id);
  const deadline = createdAt + RESPONSE_WINDOW_MS;
  const ageMs = Date.now() - createdAt;
  span.setAttributes({ ...context, ageMs });
  if (deadline <= Date.now()) {
    span.setAttribute('outcome', 'expired');
    log.warn('Interaction arrived too late to answer', { ...context, ageMs });
    return;
  }
  if (!claim(sql, interaction.id)) {
    span.setAttribute('outcome', 'duplicate');
    return;
  }

  const callback = async (response: APIInteractionResponse, files: File[] = []) => {
    const msLeft = deadline - Date.now();
    if (msLeft <= 50) {
      log.warn('No time left to answer the interaction', { ...context, msLeft });
      return false;
    }
    const route = Routes.interactionCallback(interaction.id, interaction.token);
    const requestInit =
      files.length > 0
        ? { body: multipart(response, files) }
        : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(response) };
    let sent: Response;
    try {
      sent = await discordFetch(route, {
        method: 'POST',
        ...requestInit,
        signal: AbortSignal.timeout(CALLBACK_TIMEOUT_MS),
      });
    } catch (error) {
      log.error('Could not reach Discord with the interaction reply', {
        ...context,
        msLeft,
        error,
      });
      return false;
    }
    if (!sent.ok) {
      const details = await responseDetails(sent);
      log.error('Discord refused the interaction reply', { ...context, msLeft, ...details });
    }
    return sent.ok;
  };

  if (interaction.type === InteractionType.ApplicationCommandAutocomplete) {
    const sent = await callback({
      type: InteractionResponseType.ApplicationCommandAutocompleteResult,
      data: { choices: await suggest(interaction, env, deadline) },
    });
    span.setAttribute('outcome', sent ? 'ok' : 'error');
    return;
  }
  const { data } = interaction;
  if (
    data.type !== ApplicationCommandType.ChatInput &&
    data.type !== ApplicationCommandType.Message
  ) {
    return;
  }

  const admission = runner.admit(data, { userId: user.id, guildId: interaction.guild_id });
  if (!admission.ok) {
    span.setAttribute('outcome', admission.refusal);
    await callback(ephemeral(admission.reason));
    return;
  }

  const edit = async (
    { flags: _flags, ...data }: APIInteractionResponseCallbackData,
    files: File[],
  ) => {
    const message: RESTPatchAPIWebhookWithTokenMessageJSONBody = attach(data, files);
    let edited: Response;
    try {
      edited = await discordFetch(
        Routes.webhookMessage(interaction.application_id, interaction.token, '@original'),
        { method: 'PATCH', body: multipart(message, files) },
      );
    } catch (error) {
      log.error('Could not reach Discord with the interaction edit', { ...context, error });
      return false;
    }
    if (!edited.ok) {
      const details = await responseDetails(edited);
      log.error('Discord refused the interaction edit', { ...context, ...details });
    }
    return edited.ok;
  };

  const refused = new AbortController();
  let acknowledgment: Promise<boolean> | undefined;
  const acknowledge = () =>
    (acknowledgment ??= callback({
      type: InteractionResponseType.DeferredChannelMessageWithSource,
    }).then((ok) => {
      if (!ok) refused.abort();
      return ok;
    }));

  const acknowledged = admission.deferred ? acknowledge() : Promise.resolve(true);
  const budget = admission.deferred
    ? DEFERRED_BUDGET_MS
    : deadline - Date.now() - CALLBACK_BUDGET_MS;
  const signal = AbortSignal.any([
    refused.signal,
    budget > 0 ? AbortSignal.timeout(budget) : AbortSignal.abort(),
  ]);
  const [ok, result] = await Promise.all([
    acknowledged,
    admission.run(signal, async () => {
      if (!(await acknowledge())) throw new Error('Discord did not accept the deferral');
    }),
  ]);
  if (!ok || result.outcome === 'error') {
    span.setAttribute('outcome', 'error');
    return;
  }
  const deferred = acknowledgment !== undefined;
  span.setAttribute('deferred', deferred);
  const { files = [], ...response } =
    result.outcome === 'ok' ? result.response : ephemeral(result.message);
  const sent = deferred
    ? await edit(response.data, files)
    : await callback(
        files.length > 0 ? { ...response, data: attach(response.data, files) } : response,
        files,
      );
  span.setAttribute('outcome', sent ? result.outcome : 'error');
}

async function suggest(
  interaction: APIApplicationCommandAutocompleteInteraction,
  env: CommandEnv,
  deadline: number,
) {
  const { name } = interaction.data;
  const command = getCommand(name);
  const budget = deadline - Date.now() - CALLBACK_BUDGET_MS;
  if (!command?.autocomplete || budget <= 0) return [];
  return command
    .autocomplete(interaction.data, env, AbortSignal.timeout(budget))
    .catch((error: unknown) => {
      log.error('Autocomplete failed', { command: name, error });
      return [];
    });
}

function ephemeral(content: string) {
  return reply({ content, flags: MessageFlags.Ephemeral });
}

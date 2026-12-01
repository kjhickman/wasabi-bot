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
  type APIInteractionResponseChannelMessageWithSource,
} from 'discord-api-types/v10';
import type { CommandResult } from '../commands/command.ts';
import { commandName } from '../commands/index.ts';
import type { Runner } from '../commands/runner.ts';
import {
  discordFetch,
  multipartMessage,
  multipartResponse,
  responseDetails,
  snowflakeTime,
} from '../discord.ts';
import { log } from '../log.ts';
import { claim } from '../storage.ts';

const RESPONSE_WINDOW_MS = 3_000;
const CALLBACK_BUDGET_MS = 750;
const CALLBACK_TIMEOUT_MS = 10_000;
const DEFERRED_BUDGET_MS = 120_000;
const NO_MENTIONS = { parse: [] };

export interface InteractionOptions {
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
  { sql, runner }: InteractionOptions,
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

  const callback = async (body: APIInteractionResponse | FormData) => {
    const msLeft = deadline - Date.now();
    if (msLeft <= 50) {
      log.warn('No time left to answer the interaction', { ...context, msLeft });
      return false;
    }
    const route = Routes.interactionCallback(interaction.id, interaction.token);
    const requestInit =
      body instanceof FormData
        ? { body }
        : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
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
    const budget = deadline - Date.now() - CALLBACK_BUDGET_MS;
    const choices =
      budget > 0 ? await runner.autocomplete(interaction.data, AbortSignal.timeout(budget)) : [];
    const sent = await callback({
      type: InteractionResponseType.ApplicationCommandAutocompleteResult,
      data: { choices },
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

  const edit = async ({ content, files = [] }: CommandResult) => {
    let edited: Response;
    try {
      edited = await discordFetch(
        Routes.webhookMessage(interaction.application_id, interaction.token, '@original'),
        {
          method: 'PATCH',
          body: multipartMessage({ content, allowed_mentions: NO_MENTIONS }, files),
        },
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

  const run = await runner.run(
    data,
    { userId: user.id, guildId: interaction.guild_id },
    {
      budgetMs: deadline - Date.now() - CALLBACK_BUDGET_MS,
      defer: {
        budgetMs: DEFERRED_BUDGET_MS,
        send: () => callback({ type: InteractionResponseType.DeferredChannelMessageWithSource }),
      },
    },
  );
  if (run.outcome === 'refused') {
    span.setAttribute('outcome', run.refusal);
    await callback(ephemeral(run.reason));
    return;
  }
  if (run.outcome === 'error') {
    span.setAttribute('outcome', 'error');
    return;
  }
  span.setAttribute('deferred', run.deferred);
  const sent =
    run.outcome === 'ok'
      ? run.deferred
        ? await edit(run.result)
        : await callback(replyBody(run.result))
      : run.deferred
        ? await edit({ content: run.message })
        : await callback(ephemeral(run.message));
  span.setAttribute('outcome', sent ? run.outcome : 'error');
}

function replyBody({ content, files = [] }: CommandResult): APIInteractionResponse | FormData {
  const response: APIInteractionResponseChannelMessageWithSource = {
    type: InteractionResponseType.ChannelMessageWithSource,
    data: { content, allowed_mentions: NO_MENTIONS },
  };
  return files.length > 0 ? multipartResponse(response, files) : response;
}

function ephemeral(content: string): APIInteractionResponseChannelMessageWithSource {
  return {
    type: InteractionResponseType.ChannelMessageWithSource,
    data: { content, flags: MessageFlags.Ephemeral },
  };
}

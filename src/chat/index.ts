import { tracing } from 'cloudflare:workers';
import {
  MessageFlags,
  Routes,
  type APIMessage,
  type APIUser,
  type GatewayMessageCreateDispatchData,
  type RESTPostAPIChannelMessageJSONBody,
} from 'discord-api-types/v10';
import { createChatTools, type ToolContext } from './tools.ts';
import {
  discordFetch,
  MAX_MESSAGE_LENGTH,
  messageRequest,
  responseDetails,
  snowflakeTime,
} from '../discord.ts';
import type { Runner } from '../commands/runner.ts';
import type { ChannelCache } from '../gateway/channel-cache.ts';
import { log, preview } from '../log.ts';
import type { ResponseInputItem, Tool } from '../openai.ts';
import type { Usage } from '../usage.ts';
import { promptWindow } from './window.ts';

const HISTORY_LIMIT = 100;
const MAX_TOOL_ROUNDS = 3;
const COMMAND_TIMEOUT_MS = 120_000;
const REPLY_TIMEOUT_MS = 180_000;
const RESPONSE_TIMEOUT_MS = 30_000;
const TYPING_INTERVAL_MS = 8_000;
const FAILURE_REPLY = "Sorry, I couldn't come up with a reply. Try again in a moment.";
const HOSTED_TOOLS: Tool[] = [
  { type: 'web_search' },
  { type: 'code_interpreter', container: { type: 'auto' } },
];

type Message = Pick<APIMessage, 'author' | 'content' | 'mentions'>;

export interface ChatOptions {
  bot: APIUser;
  token: string;
  usage: Usage;
  runner: Runner;
  channelCache: ChannelCache;
  signal?: AbortSignal;
}

interface Conversation extends ToolContext {
  bot: APIUser;
  dm: boolean;
  channelId: string;
  typing: Typing;
}

export function addressesBot(message: GatewayMessageCreateDispatchData, bot: APIUser) {
  const isDM = !message.guild_id;
  return !message.author.bot && (isDM || message.mentions.some((user) => user.id === bot.id));
}

export function replyToMessage(message: GatewayMessageCreateDispatchData, options: ChatOptions) {
  return tracing.enterSpan('chat', (span) => reply(message, options, span));
}

async function reply(
  message: GatewayMessageCreateDispatchData,
  {
    bot,
    token,
    usage,
    runner,
    channelCache,
    signal = AbortSignal.timeout(REPLY_TIMEOUT_MS),
  }: ChatOptions,
  span: Span,
) {
  const dm = !message.guild_id;
  const context = {
    messageId: message.id,
    channelId: message.channel_id,
    guildId: message.guild_id,
    userId: message.author.id,
  };
  span.setAttributes({ ...context, dm, ageMs: Date.now() - snowflakeTime(message.id) });
  const messagesRoute = Routes.channelMessages(message.channel_id);
  const typing = typingIndicator(() =>
    discordFetch(Routes.channelTyping(message.channel_id), { method: 'POST', token }).catch(
      () => undefined,
    ),
  );
  const send = async (content: string, files: File[] = []) => {
    const body = {
      content,
      ...(!dm && { message_reference: { message_id: message.id, fail_if_not_exists: false } }),
      allowed_mentions: { parse: [], replied_user: true },
      flags: MessageFlags.SuppressEmbeds,
    } satisfies RESTPostAPIChannelMessageJSONBody;
    await typing.settle();
    const sent = await discordFetch(messagesRoute, {
      method: 'POST',
      ...messageRequest(body, files),
      token,
    });
    if (!sent.ok) {
      log.error('Discord refused the chat reply', { ...context, ...(await responseDetails(sent)) });
      return false;
    }
    channelCache.record(await sent.json<APIMessage>());
    return true;
  };

  const userId = message.author.id;
  const hold = usage.hold('text', userId);
  if (!hold.ok) {
    span.setAttribute('outcome', hold.refusal);
    await send(hold.reason);
    return;
  }
  const { use } = hold;

  const compose = async () => {
    typing.start();
    const fetchRecent = async () => {
      const response = await discordFetch(`${messagesRoute}?limit=${HISTORY_LIMIT}`, {
        signal,
        token,
      });
      if (!response.ok) {
        log.warn('Chat history unavailable', { ...context, ...(await responseDetails(response)) });
        return undefined;
      }
      return response.json<APIMessage[]>();
    };
    const recentHistory = async () => {
      const cached = await channelCache.load(message.channel_id, message, fetchRecent);
      const { history, anchorId } = promptWindow(
        cached,
        message,
        channelCache.anchorIdOf(message.channel_id),
      );
      channelCache.setAnchorId(message.channel_id, anchorId);
      return history;
    };
    let history = await recentHistory();
    const own = firstImage([message, message.referenced_message]);
    let image = own ?? firstImage(history.toReversed());
    if (!own && image && linkExpired(image.url)) {
      channelCache.forget(message.channel_id);
      history = await recentHistory();
      image = firstImage(history.toReversed());
    }
    span.setAttributes({ history: history.length, image: image !== undefined });
    return generate([...history, message], {
      bot,
      dm,
      channelId: message.channel_id,
      typing,
      runner,
      use,
      userId,
      guildId: message.guild_id,
      image,
      signal,
    });
  };

  const composed = await compose().catch((error: unknown) => {
    log.error('Chat reply failed', { ...context, error, input: preview(message.content) });
    return undefined;
  });
  span.setAttribute('use', use.settle());
  const sent = await send(composed?.content ?? FAILURE_REPLY, composed?.files);
  span.setAttribute('outcome', composed && sent ? 'ok' : 'error');
}

async function generate(messages: Message[], conversation: Conversation) {
  const { bot, dm, channelId, typing, runner, use, signal } = conversation;
  const chatTools = createChatTools(runner.commands);
  const tools: Tool[] = [...chatTools.tools, ...HOSTED_TOOLS];
  const instructions = systemPrompt(displayName(bot), dm);
  const input = messages.flatMap((message): ResponseInputItem[] => {
    const text = readable(message);
    if (!text) return [];
    return message.author.id === bot.id
      ? [{ role: 'assistant', content: text }]
      : [{ role: 'user', content: `${displayName(message.author)}: ${text}` }];
  });
  const used = new Set<string>();
  const files: File[] = [];
  let lastResult: string | undefined;

  for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
    const response = await use.openai.respond(
      {
        instructions,
        input,
        tools,
        tool_choice: round < MAX_TOOL_ROUNDS ? 'auto' : 'none',
        reasoning: { effort: 'none' },
        max_output_tokens: 500,
        prompt_cache_key: `chat:${channelId}`,
      },
      { signal, timeoutMs: RESPONSE_TIMEOUT_MS },
    );
    const calls = response.output.filter((item) => item.type === 'function_call');
    if (!calls.length) {
      const text = response.output_text.trim() || (files.length ? '' : (lastResult ?? ''));
      if (!text && !files.length) {
        const reason = response.incomplete_details?.reason;
        const output = response.output.map((item) => item.type).join(', ') || 'nothing';
        throw new Error(
          `OpenAI returned no text (status ${response.status}${reason ? `: ${reason}` : ''}; output: ${output})`,
        );
      }
      return { content: withNote(text, used), files };
    }

    const stopTyping = typing.keepAlive();
    const results = await Promise.all(
      calls.map(async (call) => {
        const label = chatTools.commandLabel(call.name);
        if (label) used.add(label);
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(COMMAND_TIMEOUT_MS)]);
        const result = await chatTools.run(call.name, call.arguments, {
          ...conversation,
          signal: deadline,
        });
        files.push(...result.files);
        if (label) lastResult = result.output;
        return { ...result, callId: call.call_id };
      }),
    ).finally(stopTyping);
    if (results.every((result) => result.reply !== undefined)) {
      return { content: withNote(results.map((result) => result.reply).join('\n'), used), files };
    }
    const outputs = results.map(({ callId, output }): ResponseInputItem => ({
      type: 'function_call_output',
      call_id: callId,
      output,
    }));
    const toolCalls = response.output.filter(
      (item) =>
        item.type === 'function_call' ||
        item.type === 'web_search_call' ||
        item.type === 'code_interpreter_call',
    );
    input.push(...toolCalls, ...outputs);
  }
  throw new Error('OpenAI kept calling tools');
}

function firstImage(sources: (Pick<APIMessage, 'attachments'> | null | undefined)[]) {
  return sources
    .flatMap((source) => source?.attachments ?? [])
    .find((attachment) => attachment.content_type?.startsWith('image/'));
}

function linkExpired(url: string) {
  const expiry = new URL(url).searchParams.get('ex');
  return expiry !== null && Number.parseInt(expiry, 16) * 1_000 <= Date.now();
}

type Typing = ReturnType<typeof typingIndicator>;

function typingIndicator(sendTyping: () => Promise<unknown>) {
  let sentAt = -Infinity;
  let inFlight: Promise<unknown> = Promise.resolve();
  const send = () => {
    sentAt = Date.now();
    inFlight = sendTyping();
  };
  return {
    start: send,
    settle: () => inFlight,
    keepAlive() {
      if (Date.now() - sentAt >= TYPING_INTERVAL_MS) send();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const arm = () => {
        timer = setTimeout(
          () => {
            send();
            arm();
          },
          TYPING_INTERVAL_MS - (Date.now() - sentAt),
        );
      };
      arm();
      return () => clearTimeout(timer);
    },
  };
}

function withNote(text: string, used: Set<string>) {
  const note = used.size ? `\n-# used ${[...used].map((name) => `/${name}`).join(', ')}` : '';
  const limit = MAX_MESSAGE_LENGTH - note.length;
  return ((text.length > limit ? `${text.slice(0, limit - 1)}…` : text) + note).trim();
}

function readable(message: Message) {
  return message.content
    .replace(/<@!?(\d+)>/g, (mention, id: string) => {
      const user = message.mentions.find((user) => user.id === id);
      return user ? `@${displayName(user)}` : mention;
    })
    .trim();
}

function displayName(user: APIUser) {
  return user.global_name ?? user.username;
}

function systemPrompt(botName: string, dm: boolean) {
  const { place, like, commands } = dm
    ? { place: 'a Discord DM', like: 'a friend texting', commands: 'your own' }
    : {
        place: 'a Discord channel',
        like: 'a regular member of the server',
        commands: "this server's",
      };
  return [
    `You are ${botName}, a bot chatting in ${place}.`,
    `Be casual, friendly and concise, like ${like}: usually a sentence or two, and always under 1,500 characters.`,
    'Each message from someone else starts with their name.',
    'Reply to the last message, using earlier messages as context.',
    'Write only your reply, without your name in front.',
    "Search the web when the last message needs current or recent information, and use the python tool for math or data you'd otherwise work out in your head.",
    "You can't share files or charts, but images your commands make are attached to your reply automatically.",
    `Your other tools are ${commands} slash commands.`,
    "Use one when someone asks for it or it clearly fits the last message, instead of doing its job yourself (for example, don't make a random pick yourself when a command can).",
    'Only use commands for the last message, and report their results exactly.',
  ].join(' ');
}

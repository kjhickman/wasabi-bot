import {
  ApplicationCommandOptionType,
  ApplicationCommandType,
  type APIApplicationCommandInteractionDataBasicOption,
  type APIApplicationCommandOption,
  type APIAttachment,
  type RESTPostAPIChatInputApplicationCommandsJSONBody,
} from 'discord-api-types/v10';
import type { SlashCommand } from '../commands/command.ts';
import type { Runner } from '../commands/runner.ts';
import { log, preview } from '../log.ts';
import type { FunctionTool } from '../openai.ts';
import { searchStations } from '../radio/stations.ts';
import type { Use } from '../usage.ts';

const JSON_TYPES: Partial<Record<ApplicationCommandOptionType, string>> = {
  [ApplicationCommandOptionType.String]: 'string',
  [ApplicationCommandOptionType.Integer]: 'integer',
  [ApplicationCommandOptionType.Number]: 'number',
  [ApplicationCommandOptionType.Boolean]: 'boolean',
};
const DISCORD_MAX_LENGTH = 6_000;
const IMAGE_NOTE =
  'It uses the image attached to the last message, else the one on the message it replies to, else the most recent image in the channel.';
const REPLY_WITH_RESULT = 'reply_with_result';

type Definition = RESTPostAPIChatInputApplicationCommandsJSONBody;
type Value = string | number | boolean | null;

interface Entry {
  name: string;
  description: string;
  options: APIApplicationCommandOption[];
  subcommand?: string;
}

interface OfferedEntry extends Entry {
  command: SlashCommand;
  tool: FunctionTool;
}

interface ToolResult {
  output: string;
  files: File[];
  reply?: string;
}

export interface ToolContext {
  runner: Runner;
  use: Use;
  userId: string;
  guildId?: string | undefined;
  image?: APIAttachment | undefined;
  signal: AbortSignal;
}

const radioSearch: FunctionTool = {
  type: 'function',
  name: 'radio_search',
  description:
    'Search internet radio stations by name or genre, most played first. radio_play already takes a station name or genre and plays the most played match, so search only when someone wants to see the options, or radio_play could not find what they asked for. To play a result, pass its id as the station to radio_play.',
  strict: true,
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'A station name or genre, like "classic rock"' },
    },
    required: ['query'],
    additionalProperties: false,
  },
};

export function createChatTools(commands: readonly SlashCommand[]) {
  const offered: OfferedEntry[] = commands.flatMap((command) =>
    offers(command.definition).map((entry) => ({ ...entry, command })),
  );
  const tools: FunctionTool[] = [...offered.map((entry) => entry.tool), radioSearch];

  return {
    tools,

    commandLabel(name: string) {
      const entry = offered.find((entry) => entry.name === name);
      return entry && label(entry);
    },

    async run(name: string, json: string, context: ToolContext): Promise<ToolResult> {
      if (name === radioSearch.name) return runRadioSearch(json, context.signal);
      return runCommand(offered, name, json, context);
    },
  };
}

function entries(definition: Definition): Entry[] {
  const { name, description, options = [] } = definition;
  const subcommands = options.filter(
    (option) => option.type === ApplicationCommandOptionType.Subcommand,
  );
  if (!subcommands.length) return [{ name, description, options }];
  return subcommands.map((subcommand) => ({
    name: `${name}_${subcommand.name}`,
    description: subcommand.description,
    options: subcommand.options ?? [],
    subcommand: subcommand.name,
  }));
}

function tool({ name, description, options: all }: Entry): FunctionTool | undefined {
  const options = all.filter((option) => !isAttachment(option));
  if (!options.every((option) => JSON_TYPES[option.type])) return undefined;
  const usesImage = options.length < all.length;
  return {
    type: 'function',
    name,
    description: usesImage ? `${description} ${IMAGE_NOTE}` : description,
    strict: true,
    parameters: {
      type: 'object',
      properties: {
        ...Object.fromEntries(options.map((option) => [option.name, parameter(option)])),
        [REPLY_WITH_RESULT]: {
          type: 'boolean',
          description:
            "True to send the command's result as your whole reply, as is. False if you need to do more after it, like comment on the result or use another tool.",
        },
      },
      required: [...options.map((option) => option.name), REPLY_WITH_RESULT],
      additionalProperties: false,
    },
  };
}

function offers(definition: Definition) {
  if (definition.default_member_permissions != null) return [];
  return entries(definition).flatMap((entry) => {
    const offer = tool(entry);
    return offer ? [{ ...entry, tool: offer }] : [];
  });
}

function label({ command, subcommand }: OfferedEntry) {
  return [command.definition.name, subcommand].filter(Boolean).join(' ');
}

async function runRadioSearch(json: string, signal: AbortSignal): Promise<ToolResult> {
  try {
    const query = (JSON.parse(json) as { query: string }).query.trim();
    const stations = await searchStations(query, signal);
    const output = stations.length ? JSON.stringify(stations) : `No stations matched "${query}".`;
    return { output, files: [] };
  } catch (error) {
    log.error('Chat radio search failed', { error, input: preview(json) });
    return { output: 'Error: the station search failed.', files: [] };
  }
}

async function runCommand(
  offered: OfferedEntry[],
  name: string,
  json: string,
  { runner, use, userId, guildId, image, signal }: ToolContext,
): Promise<ToolResult> {
  const failure = (message: string) => ({ output: `Error: ${message}`, files: [] });
  const entry = offered.find((entry) => entry.name === name);
  if (!entry) return failure('unknown command.');
  const { command } = entry;

  let options: APIApplicationCommandInteractionDataBasicOption[];
  let replyWithResult: boolean;
  try {
    const args = JSON.parse(json) as Record<string, Value>;
    replyWithResult = args[REPLY_WITH_RESULT] === true;
    options = [];
    for (const option of entry.options) {
      if (isAttachment(option)) {
        if (image) {
          options.push({
            name: option.name,
            type: ApplicationCommandOptionType.Attachment,
            value: image.id,
          });
        }
        continue;
      }
      const value = args[option.name];
      if (value == null) continue;
      if (option.type === ApplicationCommandOptionType.String && typeof value === 'string') {
        const { min_length: min = 0, max_length: max = DISCORD_MAX_LENGTH } = option;
        if (value.length < min || value.length > max) {
          return failure(`${option.name} must be ${min} to ${max} characters long.`);
        }
      }
      if (
        (option.type === ApplicationCommandOptionType.Integer ||
          option.type === ApplicationCommandOptionType.Number) &&
        typeof value === 'number'
      ) {
        const { min_value: min = -Infinity, max_value: max = Infinity } = option;
        if (value < min || value > max) {
          return failure(`${option.name} must be ${min} to ${max}.`);
        }
      }
      options.push({
        name: option.name,
        type: option.type,
        value,
      } as APIApplicationCommandInteractionDataBasicOption);
    }
  } catch (error) {
    const input = preview(json);
    log.error('Command failed', { command: `/${label(entry)}`, userId, guildId, error, input });
    return failure('the command failed.');
  }

  const run = await runner.run(
    {
      id: '0',
      type: ApplicationCommandType.ChatInput,
      name: command.definition.name,
      options: entry.subcommand
        ? [{ type: ApplicationCommandOptionType.Subcommand, name: entry.subcommand, options }]
        : options,
      ...(image && { resolved: { attachments: { [image.id]: image } } }),
    },
    { userId, guildId, cover: use, inChat: true },
    { signal },
  );
  if (run.outcome === 'refused') return failure(run.reason);
  if (run.outcome === 'command_error') return failure(run.message);
  if (run.outcome === 'error') return failure('the command failed.');
  const { content, files: commandFiles = [] } = run.result;
  const files = command.textOnlyInChat ? [] : commandFiles;
  const note = files.length ? '\nThe image is attached to your reply.' : '';
  return {
    output: content + note,
    files,
    ...(replyWithResult && { reply: content }),
  };
}

function isAttachment(option: APIApplicationCommandOption) {
  return option.type === ApplicationCommandOptionType.Attachment;
}

function parameter(option: APIApplicationCommandOption) {
  const type = JSON_TYPES[option.type]!;
  const choices: Value[] | undefined =
    'choices' in option ? option.choices?.map((choice) => choice.value) : undefined;
  return {
    type: option.required ? type : [type, 'null'],
    description: option.description,
    ...(choices && { enum: option.required ? choices : [...choices, null] }),
    ...('min_value' in option && option.min_value !== undefined && { minimum: option.min_value }),
    ...('max_value' in option && option.max_value !== undefined && { maximum: option.max_value }),
  };
}

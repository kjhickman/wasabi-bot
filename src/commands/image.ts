import { ApplicationCommandOptionType, ApplicationCommandType } from 'discord-api-types/v10';
import { attachmentOption, download, MAX_UPLOAD_BYTES, stringOption } from '../discord.ts';
import { log, preview } from '../log.ts';
import { ModerationBlockedError } from '../openai.ts';
import { CommandError, type SlashCommand } from './command.ts';

const IMAGE_FORMAT = 'webp';
const IMAGE_OPTIONS = {
  size: 'auto',
  quality: 'medium',
  output_format: IMAGE_FORMAT,
  output_compression: 80,
} as const;
const EDITABLE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const MAX_PROMPT_LENGTH = 1_000;

export const imagine = {
  definition: {
    name: 'imagine',
    description: 'Generate an image from a description.',
    type: ApplicationCommandType.ChatInput,
    options: [
      {
        type: ApplicationCommandOptionType.String,
        name: 'prompt',
        description: 'What the image should show',
        required: true,
        min_length: 1,
        max_length: MAX_PROMPT_LENGTH,
      },
    ],
  },
  deferred: true,
  kind: 'image',

  async execute(data, { openai, signal }) {
    const prompt = stringOption(data, 'prompt');
    if (!prompt) throw new CommandError('Describe the image you want.');

    return respond(prompt, () => openai.generateImage({ ...IMAGE_OPTIONS, prompt }, { signal }));
  },
} satisfies SlashCommand;

export const edit = {
  definition: {
    name: 'edit',
    description: 'Change an image based on a description.',
    type: ApplicationCommandType.ChatInput,
    options: [
      {
        type: ApplicationCommandOptionType.Attachment,
        name: 'image',
        description: 'The image to change',
        required: true,
      },
      {
        type: ApplicationCommandOptionType.String,
        name: 'prompt',
        description: 'How to change the image',
        required: true,
        min_length: 1,
        max_length: MAX_PROMPT_LENGTH,
      },
    ],
  },
  deferred: true,
  kind: 'image',

  async execute(data, { openai, signal }) {
    const image = attachmentOption(data, 'image');
    const prompt = stringOption(data, 'prompt');
    if (!image?.content_type || !EDITABLE_TYPES.has(image.content_type)) {
      throw new CommandError('Upload a PNG, JPEG, or WebP image to edit.');
    }
    if (image.size > MAX_UPLOAD_BYTES) {
      throw new CommandError('That image is too big. Upload one under 10 MB.');
    }
    if (!prompt) throw new CommandError('Describe how to change the image.');

    return respond(prompt, async () => {
      const file = await download(image, signal);
      return openai.editImage({ ...IMAGE_OPTIONS, image: file, prompt }, { signal });
    });
  },
} satisfies SlashCommand;

async function respond(prompt: string, create: () => Promise<Uint8Array>) {
  try {
    const bytes = await create();
    return {
      content: `> ${prompt.replace(/\s+/g, ' ')}`,
      files: [new File([bytes], `image.${IMAGE_FORMAT}`, { type: `image/${IMAGE_FORMAT}` })],
    };
  } catch (error) {
    if (error instanceof ModerationBlockedError) {
      throw new CommandError("OpenAI's safety filter blocked that. Try a different description.");
    }
    log.error('Image command failed', { error, input: preview(prompt) });
    throw new CommandError("I couldn't make that image. Try again.");
  }
}

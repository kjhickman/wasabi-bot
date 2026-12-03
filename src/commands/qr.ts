import { ApplicationCommandOptionType, ApplicationCommandType } from 'discord-api-types/v10';
import QRCode from 'qrcode';
import { stringOption } from '../discord.ts';
import { log, preview } from '../log.ts';
import { CommandError, type SlashCommand } from './command.ts';

const MAX_TEXT_LENGTH = 1_000;

export const qr = {
  definition: {
    name: 'qr',
    description: 'Turn text or a link into a QR code image.',
    type: ApplicationCommandType.ChatInput,
    options: [
      {
        type: ApplicationCommandOptionType.String,
        name: 'text',
        description: 'What the QR code holds, like a link',
        required: true,
        min_length: 1,
        max_length: MAX_TEXT_LENGTH,
      },
    ],
  },

  async execute(data) {
    const text = stringOption(data, 'text');
    if (!text) {
      throw new CommandError('Give me some text or a link to put in the QR code.');
    }

    let png: Uint8Array;
    try {
      png = await QRCode.toBuffer(text, { type: 'png', scale: 8 });
    } catch (error) {
      log.warn('QR code did not fit', { error, input: preview(text) });
      throw new CommandError("That's too much to fit in a QR code. Try shorter text.");
    }
    return {
      content: `> ${text.replace(/\s+/g, ' ')}`,
      files: [new File([png], 'qr.png', { type: 'image/png' })],
    };
  },
} satisfies SlashCommand;
